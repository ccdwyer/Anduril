import { assert, describe, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import { WorkflowDefId } from "@t3tools/contracts/factoryAuthoring";
import { LOCAL_COORDINATOR_WORKER_ID } from "@t3tools/contracts/factoryFleet";
import { IntakeOutboxId, WorkItemId } from "@t3tools/contracts/factoryIntake";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { defineIntakePlugin } from "@t3tools/factory-intake-sdk";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { makeFakePluginHost } from "../../verification/fakes/FakeVerificationPorts.ts";
import { PluginHostPort } from "../../plugins/host/PluginHostPort.ts";
import { runFleetMigrations } from "../../fleet/registry/FleetMigrations.ts";
import { runSchedulerMigrations } from "../../fleet/scheduler/SchedulerMigrations.ts";
import * as WorkerRegistry from "../../fleet/registry/WorkerRegistry.ts";
import { WorkerRegistryPort } from "../../fleet/registry/WorkerRegistryPort.ts";
import { makeFakeProjectRoleStore } from "../../fleet/fakes/FakeFleetPorts.ts";
import { ProjectRoleError, ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import type { C2RpcSession } from "../IntakeGateways.ts";
import { IntakeStorePort } from "./IntakeStorePort.ts";
import { WorkflowStarterError, WorkflowStarterPort } from "../../workflows/WorkflowStarterPort.ts";
import * as ManualPmPushPlugin from "../manual/ManualPmPushPlugin.ts";
import { mobileRefusal } from "../manual/MobileVerifierReadiness.ts";
import * as PayloadRedactor from "../redaction/PayloadRedactor.ts";
import { runFactoryFeatureMigrations } from "../../features/FeatureMigrations.ts";
import { runFactoryExecutionMigrations } from "../../execution/ExecutionMigrations.ts";
import { ANSWER_LIMIT_MS } from "../../execution/TurnTimeLimit.ts";
import { runOrgPolicyMigrations } from "../../org/policies/OrgPolicyMigrations.ts";
import { runRolesMigrations } from "../../roles/RolesMigrations.ts";
import { runFactorySteeringMigrations } from "../../steering/SteeringMigrations.ts";
import { runWorkflowCompositionMigrations } from "../../workflows/WorkflowCompositionMigrations.ts";
import { runInterpreterMigrations } from "../../interpreter/InterpreterMigrations.ts";
import { checkBoardStates } from "./BoardOperations.testSupport.ts";
import { runIntakeMigrations } from "./IntakeMigrations.ts";
import * as AuditLogStore from "../../ops/audit/AuditLogStore.ts";
import { runComplianceMigrations } from "../../ops/audit/ComplianceMigrations.ts";
import * as IntakeOutboxWorker from "./IntakeOutboxWorker.ts";
import * as IntakePluginRegistry from "./IntakePluginRegistry.ts";
import * as IntakePollerScheduler from "./IntakePollerScheduler.ts";
import { IntakeRpc, layer as intakeLayer } from "./IntakeRpc.ts";
import * as IntakeStore from "./IntakeStore.ts";
import { pinCandidatePresets } from "../../plugins/host/CandidateVerifierPresets.ts";

const checkedIntake = Effect.map(IntakeRpc, (rpc): IntakeRpc["Service"] => ({
  ...rpc,
  listWorkItems: (input, session) =>
    rpc
      .listWorkItems(input, session)
      .pipe(Effect.tap((result) => checkBoardStates(result.operations ?? []))),
}));

const layer = Layer.effect(IntakeRpc, checkedIntake).pipe(Layer.provide(intakeLayer));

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
      const activeProjects = new Map<ProjectId, WorkItemId>();
      const rpcLayer = layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            storeLayer,
            manualLayer,
            pollerLayer,
            rolesLayer,
            sqlite,
            Layer.succeed(IntakeOutboxWorker.IntakeOutboxWorker, {
              startedAtMs: 100,
              activeProjects,
              drainOnce: () => Effect.die("unused"),
            }),
          ),
        ),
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
        const requestId = FactoryRequestId.make("chat-root");
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, payload_json TEXT, deleted_at TEXT)`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES (${requestId}, ${PROJECT_ALPHA}, ${JSON.stringify({ lineage: { rootThreadId: requestId } })},NULL)`;
        const submission = {
          projectId: PROJECT_ALPHA,
          requestId,
          title: TrimmedNonEmptyString.make("Checkout regression"),
          summary: "Discount code resets cart total",
          severity: "high" as const,
          targetPlatforms: [TrimmedNonEmptyString.make("web")],
          clientSubmissionId: TrimmedNonEmptyString.make("sub-alpha-1"),
        };
        let authorized = false;
        const manualAlpha = yield* rpc.submitManualPush(submission, PM_ALICE_SESSION).pipe(
          Effect.provideService(
            ProjectRolePort,
            ProjectRolePort.of({
              ...roles.service,
              resolveActor: (session) =>
                roles.service.resolveActor(authorized ? OPERATOR_SESSION : session),
              canAccessProject: (check) =>
                roles.service.canAccessProject(check).pipe(
                  Effect.tap((allowed) =>
                    Effect.sync(() => {
                      authorized = allowed;
                    }),
                  ),
                ),
            }),
          ),
        );
        assert.isTrue(authorized);
        assert.isFalse(manualAlpha.deduplicated);
        assert.strictEqual(manualAlpha.workItem.requestId, requestId);
        const [row] = yield* sql<{
          readonly payload_json: string;
        }>`SELECT payload_json FROM factory_intake_outbox WHERE work_item_id = ${manualAlpha.workItem.workItemId}`;
        const payload = JSON.parse(row!.payload_json);
        assert.strictEqual(payload.requestId, requestId);
        assert.strictEqual(payload.pmThreadId, requestId);
        assert.strictEqual(payload.pmActorId, "pm-alice");
        const otherActor = yield* Effect.flip(rpc.submitManualPush(submission, OPERATOR_SESSION));
        assert.strictEqual(otherActor.reason, "invalid_input");
        const sameActor = yield* rpc.submitManualPush(submission, PM_ALICE_SESSION).pipe(
          Effect.provideService(ProjectRolePort, {
            ...roles.service,
            canAccessProject: (check) =>
              check.action === "manage_intake"
                ? Effect.succeed(false)
                : roles.service.canAccessProject(check),
            hasSubmissionGrant: (actor, project) =>
              Effect.succeed(actor === "pm-alice" && project === PROJECT_ALPHA),
          }),
        );
        assert.isTrue(sameActor.deduplicated);
        assert.strictEqual(sameActor.workItem.occurrenceCount, 2);
        const pm = {
          projectId: PROJECT_ALPHA,
          actorId: SteeringAuthorId.make("pm-alice"),
          role: "pm" as const,
        };
        const expired = yield* rpc.submitManualPush(submission, PM_ALICE_SESSION).pipe(
          Effect.provideService(ProjectRolePort, {
            ...roles.service,
            getProjectForRequest: (request) =>
              roles.service
                .getProjectForRequest(request)
                .pipe(Effect.tap(() => roles.service.revokeRole(pm))),
          }),
          Effect.result,
        );
        assert.strictEqual(
          expired._tag === "Failure" ? expired.failure.reason : "accepted",
          "not_permitted",
        );
        const revoked = yield* rpc.submitManualPush(submission, PM_ALICE_SESSION).pipe(Effect.flip);
        assert.strictEqual(revoked.reason, "not_permitted");
        // With member sign-in on, a session that never signed in is refused, not a storage fault.
        const signIn = "Sign in with the configured identity provider to access Factory.";
        const unsigned = yield* rpc
          .restartWorkItem(
            { projectId: PROJECT_ALPHA, workItemId: manualAlpha.workItem.workItemId },
            PM_ALICE_SESSION,
          )
          .pipe(
            Effect.provideService(ProjectRolePort, {
              ...roles.service,
              resolveActor: () =>
                Effect.fail(new ProjectRoleError({ reason: "not_permitted", message: signIn })),
            }),
            Effect.flip,
          );
        assert.deepStrictEqual([unsigned.reason, unsigned.message], ["not_permitted", signIn]);
        yield* roles.service.setRole(pm);
        const owner = { ...pm, role: "owner" as const };
        yield* roles.service.setRole(owner);
        const downgraded = yield* rpc
          .submitManualPush(
            {
              ...submission,
              workflow: {
                workflowId: WorkflowDefId.make("custom"),
                version: 1,
                canonicalSha256: "a".repeat(64),
              },
            },
            PM_ALICE_SESSION,
          )
          .pipe(
            Effect.provideService(ProjectRolePort, {
              ...roles.service,
              getProjectForRequest: (request) =>
                roles.service
                  .getProjectForRequest(request)
                  .pipe(Effect.tap(() => roles.service.revokeRole(owner))),
            }),
            Effect.result,
          );
        yield* sql`CREATE TABLE factory_stock_threads (thread_id TEXT PRIMARY KEY)`;
        yield* sql`INSERT INTO factory_stock_threads VALUES (${requestId})`;
        const excluded = yield* Effect.result(
          rpc.submitManualPush(
            { ...submission, clientSubmissionId: "after-drain" },
            PM_ALICE_SESSION,
          ),
        );
        assert.deepStrictEqual(
          [downgraded, excluded].map((result) =>
            result._tag === "Failure" ? result.failure.reason : "accepted",
          ),
          ["not_permitted", "not_permitted"],
        );
        assert.isTrue(excluded._tag === "Failure" && "excludedChat" in excluded.failure);
        assert.isFalse(downgraded._tag === "Failure" && "excludedChat" in downgraded.failure);
        yield* sql`DELETE FROM factory_stock_threads`;
        const lookup = yield* rpc.getWorkItem(
          { workItemId: manualAlpha.workItem.workItemId },
          PM_ALICE_SESSION,
        );
        assert.strictEqual(lookup.workItem.occurrenceCount, 2);
        for (const receipt of [manualAlpha, sameActor, lookup]) {
          assert.strictEqual(receipt.workItem.pmActorId, "pm-alice");
        }
        const foreign = yield* rpc
          .submitManualPush(
            {
              projectId: PROJECT_BETA,
              requestId,
              title: "Wrong project",
              summary: "Must not enqueue",
              severity: "low",
              targetPlatforms: [],
              clientSubmissionId: "sub-foreign",
            },
            OPERATOR_SESSION,
          )
          .pipe(Effect.flip);
        assert.strictEqual(foreign.reason, "not_permitted");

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
        yield* host.bindProject({
          projectId: PROJECT_ALPHA,
          pluginName: ManualPmPushPlugin.MANUAL_PM_PUSH_PLUGIN_NAME,
          enabled: true,
          config: {},
        });
        const manualPoll = yield* rpc
          .triggerPollNow(
            {
              projectId: PROJECT_ALPHA,
              pluginName: TrimmedNonEmptyString.make(ManualPmPushPlugin.MANUAL_PM_PUSH_PLUGIN_NAME),
            },
            OPERATOR_SESSION,
          )
          .pipe(
            Effect.match({
              onFailure: (error) => error.reason,
              onSuccess: (result) => result.cursor.lastPolledAtMs,
            }),
          );
        assert.strictEqual(manualPoll, "plugin_not_found");

        // Alice only sees Alpha work items and cursors (never Beta).
        const aliceList = yield* rpc.listWorkItems({}, PM_ALICE_SESSION);
        assert.strictEqual(aliceList.workItems.length, 2);
        assert.strictEqual(
          aliceList.workItems.find((item) => item.requestId === requestId)?.pmActorId,
          "pm-alice",
        );
        assert.isTrue(aliceList.workItems.every((item) => item.projectId === PROJECT_ALPHA));

        const project = yield* rpc.listWorkItems({ projectId: PROJECT_ALPHA }, PM_ALICE_SESSION);
        assert.deepEqual(project.workItems, aliceList.workItems);
        const chat = yield* rpc.listWorkItems(
          { projectId: PROJECT_ALPHA, requestId },
          PM_ALICE_SESSION,
        );
        assert.deepEqual(
          chat.workItems,
          aliceList.workItems.filter((item) => item.requestId === requestId),
        );
        assert.isEmpty(
          (yield* rpc.listWorkItems({ projectId: PROJECT_BETA, requestId }, OPERATOR_SESSION))
            .workItems,
        );
        assert.strictEqual(
          (yield* Effect.flip(rpc.listWorkItems({ requestId }, PM_ALICE_SESSION))).reason,
          "not_permitted",
        );
        assert.strictEqual(
          (yield* Effect.flip(
            rpc.listWorkItems({ projectId: PROJECT_BETA, requestId }, PM_ALICE_SESSION),
          )).reason,
          "not_permitted",
        );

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
        assert.notInclude(aliceGetBetaErr.message, PROJECT_BETA);

        const aliceCursors = yield* rpc.listCursors({}, PM_ALICE_SESSION);
        assert.isTrue(aliceCursors.cursors.every((c) => c.projectId === PROJECT_ALPHA));

        // A session remap during a scoped read cannot borrow the replacement actor's access.
        const outcomes = [];
        for (const read of [
          rpc.listWorkItems({ projectId: PROJECT_BETA }, PM_ALICE_SESSION).pipe(Effect.asVoid),
          rpc.listCursors({ projectId: PROJECT_BETA }, PM_ALICE_SESSION).pipe(Effect.asVoid),
        ]) {
          let lookups = 0;
          const result = yield* read.pipe(
            Effect.provideService(
              ProjectRolePort,
              ProjectRolePort.of({
                ...roles.service,
                resolveActor: (session) =>
                  roles.service.resolveActor(++lookups === 1 ? session : OPERATOR_SESSION),
              }),
            ),
            Effect.match({ onFailure: (error) => error.reason, onSuccess: () => "allowed" }),
          );
          outcomes.push(result);
        }
        assert.deepStrictEqual(outcomes, ["not_permitted", "not_permitted"]);

        // An account switch while reading must not return the operator's Beta data to Alice.
        const afterSwitch = [];
        for (const read of [
          rpc.listWorkItems({ projectId: PROJECT_BETA }, OPERATOR_SESSION).pipe(Effect.asVoid),
          rpc.listCursors({ projectId: PROJECT_BETA }, OPERATOR_SESSION).pipe(Effect.asVoid),
          rpc.listWorkItems({}, OPERATOR_SESSION).pipe(Effect.asVoid),
          rpc.listCursors({}, OPERATOR_SESSION).pipe(Effect.asVoid),
          rpc
            .getWorkItem({ workItemId: manualBeta.workItem.workItemId }, OPERATOR_SESSION)
            .pipe(Effect.asVoid),
        ]) {
          let lookups = 0;
          afterSwitch.push(
            yield* read.pipe(
              Effect.provideService(ProjectRolePort, {
                ...roles.service,
                resolveActor: (session) =>
                  roles.service.resolveActor(++lookups === 1 ? session : PM_ALICE_SESSION),
              }),
              Effect.match({ onFailure: (error) => error.reason, onSuccess: () => "allowed" }),
            ),
          );
        }
        assert.deepStrictEqual(afterSwitch, Array(5).fill("not_permitted"));

        // Membership is retained when an organization policy denies reading a project.
        const withoutRead = (deniedProject: ProjectId) =>
          Effect.provideService(
            ProjectRolePort,
            ProjectRolePort.of({
              ...roles.service,
              canAccessProject: (check) =>
                check.action === "read_request" && check.projectId === deniedProject
                  ? Effect.succeed(false)
                  : roles.service.canAccessProject(check),
            }),
          );
        const blocked = yield* rpc
          .listWorkItems({ projectId: PROJECT_ALPHA }, PM_ALICE_SESSION)
          .pipe(withoutRead(PROJECT_ALPHA), Effect.flip);
        assert.strictEqual(blocked.reason, "not_permitted");
        const replayAfterReadRevoked = yield* rpc
          .submitManualPush(submission, PM_ALICE_SESSION)
          .pipe(
            withoutRead(PROJECT_ALPHA),
            Effect.match({ onFailure: (error) => error.reason, onSuccess: () => "receipt" }),
          );
        assert.strictEqual(replayAfterReadRevoked, "not_permitted");
        const unchanged = yield* rpc.getWorkItem(
          { workItemId: manualAlpha.workItem.workItemId },
          PM_ALICE_SESSION,
        );
        assert.strictEqual(unchanged.workItem.occurrenceCount, 2);
        const scoped = yield* rpc
          .listWorkItems({ limit: 2 }, OPERATOR_SESSION)
          .pipe(withoutRead(PROJECT_BETA));
        assert.deepStrictEqual(scoped.workItems, aliceLimited.workItems);
        assert.isAbove(aliceCursors.cursors.length, 0);
        const hidden = yield* rpc
          .listCursors({}, PM_ALICE_SESSION)
          .pipe(withoutRead(PROJECT_ALPHA));
        assert.isEmpty(hidden.cursors);
        assert.isUndefined(aliceList.operations);
        const denied = yield* Effect.flip(
          rpc.listWorkItems({ projectId: PROJECT_BETA, includeOperations: true }, PM_ALICE_SESSION),
        );
        assert.strictEqual(denied.reason, "not_permitted");
        const unscoped = yield* Effect.flip(
          rpc.listWorkItems({ includeOperations: true }, PM_ALICE_SESSION),
        );
        assert.strictEqual(unscoped.reason, "not_permitted");
        yield* runWorkflowCompositionMigrations();
        yield* runInterpreterMigrations();
        yield* runFactoryExecutionMigrations();
        yield* runFactorySteeringMigrations();
        yield* runOrgPolicyMigrations();
        const inbox = {
          includeOperations: true,
          inboxActorId: SteeringAuthorId.make("op-root"),
          limit: 2,
        };
        yield* sql`UPDATE factory_intake_outbox SET status='failed' WHERE work_item_id=${manualBeta.workItem.workItemId}`;
        const oldest = yield* rpc.listWorkItems(inbox, OPERATOR_SESSION);
        assert.sameMembers(
          oldest.workItems.map((item) => item.projectId),
          [PROJECT_ALPHA, PROJECT_BETA],
        );
        assert.strictEqual(
          oldest.operations?.find((op) => op.projectId === PROJECT_BETA)?.intake,
          "failed",
        );
        const restricted = yield* rpc
          .listWorkItems(inbox, OPERATOR_SESSION)
          .pipe(withoutRead(PROJECT_BETA));
        assert.strictEqual(restricted.workItems.length, 2);
        assert.isTrue(restricted.workItems.every((item) => item.projectId === PROJECT_ALPHA));
        assert.strictEqual(restricted.operations?.length, 2);
        assert.isTrue(restricted.operations?.every((op) => op.projectId === PROJECT_ALPHA));
        const history = { includeOperations: true, historyActorId: inbox.inboxActorId, limit: 2 };
        const readable = yield* rpc
          .listWorkItems(history, OPERATOR_SESSION)
          .pipe(withoutRead(PROJECT_BETA));
        assert.lengthOf(readable.workItems, 2);
        assert.isTrue(readable.workItems.every((item) => item.projectId === PROJECT_ALPHA));
        assert.isTrue(readable.operations?.every((op) => op.projectId === PROJECT_ALPHA));
        assert.strictEqual(
          (yield* Effect.flip(rpc.listWorkItems(history, PM_ALICE_SESSION))).reason,
          "not_permitted",
        );
        const staleAccount = yield* Effect.flip(rpc.listWorkItems(inbox, PM_ALICE_SESSION));
        assert.strictEqual(staleAccount.reason, "not_permitted");
        const loadBoard = rpc.listWorkItems(
          { projectId: PROJECT_ALPHA, includeOperations: true, source: "manual" },
          PM_ALICE_SESSION,
        );
        const polledItem = aliceList.workItems.find((item) => item.source !== "manual")!;
        yield* runFleetMigrations();
        yield* sql`INSERT INTO factory_builder_choices VALUES(${PROJECT_ALPHA},'removed','Workshop','{}')`;
        assert.deepStrictEqual((yield* loadBoard).operations?.[0]?.waitingForBuilder, {
          name: "Workshop",
          reason: "removed",
        });
        activeProjects.set(PROJECT_ALPHA, polledItem.workItemId);
        assert.deepStrictEqual((yield* loadBoard).operations?.[0]?.queueWait, {
          building: polledItem.redactedSummary,
        });
        assert.isUndefined((yield* loadBoard).operations?.[0]?.waitingForBuilder);
        yield* sql`DELETE FROM factory_builder_choices`;
        activeProjects.set(PROJECT_ALPHA, manualAlpha.workItem.workItemId);
        const other = yield* rpc.listWorkItems(
          { projectId: PROJECT_ALPHA, includeOperations: true },
          PM_ALICE_SESSION,
        );
        const building = "Checkout regression: Discount code resets cart total";
        assert.deepStrictEqual(
          other.operations?.find((op) => op.workItemId === polledItem.workItemId)?.queueWait,
          { building },
        );
        assert.strictEqual(
          other.workItems.find((item) => item.workItemId === manualAlpha.workItem.workItemId)?.name,
          building,
        );
        yield* sql`CREATE TABLE orchestration_v2_projection_runtime_requests(runtime_request_id TEXT, thread_id TEXT, kind TEXT, status TEXT, created_at TEXT, resolved_at TEXT, payload_json TEXT)`;
        yield* sql`CREATE TABLE orchestration_v2_projection_turn_items(thread_id TEXT, type TEXT, status TEXT, updated_at TEXT, payload_json TEXT)`;
        yield* sql`CREATE TABLE orchestration_v2_projection_runs(run_id TEXT, thread_id TEXT, requested_at TEXT, completed_at TEXT, payload_json TEXT)`;
        yield* sql`CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY, aggregate_kind TEXT, stream_id TEXT, occurred_at TEXT, command_id TEXT, application_event_version INTEGER NOT NULL DEFAULT 1)`;
        yield* sql`INSERT INTO factory_execution_correlations(correlation_id,project_id,request_id,outer_run_id,
          status,created_at_ms,updated_at_ms) VALUES ('asks',${PROJECT_ALPHA},${requestId},'outer','running',1,1)`;
        yield* sql`INSERT INTO factory_dispatch_outbox(dispatch_id,correlation_id,node_id,step_id,attempt_id,
          provider_family,model,status,project_id,request_id,thread_id,created_at_ms,updated_at_ms)
          VALUES('asks','asks','build','step','asks:build','codex','m','dispatched',${PROJECT_ALPHA},${requestId},'builder',1,1)`;
        yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests VALUES
          ('q','builder','user_input','pending','2096-10-02T07:07:00.000Z',NULL,'{"responseCapability":{"type":"live"}}')`;
        const asking = yield* rpc.listWorkItems(
          { projectId: PROJECT_ALPHA, includeOperations: true },
          PM_ALICE_SESSION,
        );
        const askedAtMs = Date.parse("2096-10-02T07:07:00.000Z");
        // Only the reader's own wait names the question, with what its build's card already sends.
        assert.deepStrictEqual(
          asking.operations?.find((op) => op.workItemId === polledItem.workItemId)
            ?.queueWait as unknown,
          {
            building,
            question: { threadId: "builder", askedAtMs, answerByMs: askedAtMs + ANSWER_LIMIT_MS },
          },
        );
        activeProjects.clear();
        for (const id of ["other", "third", "fourth"])
          activeProjects.set(ProjectId.make(id), WorkItemId.make(id));
        assert.deepStrictEqual((yield* loadBoard).operations?.[0]?.queueWait, { running: 3 });
        yield* sql`DELETE FROM factory_dispatch_outbox WHERE dispatch_id='asks'`;
        yield* sql`DELETE FROM factory_execution_correlations WHERE correlation_id='asks'`;
        yield* sql`DROP TABLE orchestration_v2_projection_runtime_requests`;
        yield* sql`DROP TABLE orchestration_v2_projection_turn_items`;
        yield* sql`DROP TABLE orchestration_v2_projection_runs`;
        yield* sql`DROP TABLE orchestration_events`;
        activeProjects.delete(ProjectId.make("other"));
        activeProjects.set(PROJECT_ALPHA, WorkItemId.make("unavailable"));
        assert.isUndefined((yield* loadBoard).operations?.[0]?.queueWait);
        activeProjects.clear();
        const pending = yield* loadBoard;
        assert.isUndefined(pending.operations?.[0]?.queueWait);
        yield* runSchedulerMigrations();
        const registry = yield* WorkerRegistryPort.pipe(Effect.provide(WorkerRegistry.layer));
        const local = LOCAL_COORDINATOR_WORKER_ID;
        yield* registry.enroll({
          workerId: local,
          hostName: "fixture",
          os: "linux",
          capabilities: ["headless.build"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 2,
        });
        yield* sql`INSERT INTO factory_fleet_leases(lease_id,worker_id,project_id,request_id,run_id,step_id,attempt_id,
          slot_id,pool_kind,fence_token,emitter_id,emitter_epoch,acquired_at_ms,expires_at_ms,active)
          VALUES ('check',${local},'other','request','run','build','attempt','scheduled','headless',1,'verify',1,0,999999,1)`;
        yield* sql`INSERT INTO factory_scheduler_slots
          (slot_id,worker_id,pool_kind,occupied_by_request_id,occupied_by_run_id,occupied_by_step_id,occupied_by_project_id,assigned_at_ms)
          VALUES ('scheduled',${local},'headless','request','run','build','other',1)`;
        assert.isUndefined((yield* loadBoard).operations?.[0]?.queueWait);
        yield* sql`UPDATE factory_scheduler_slots SET slot_id='other-slot'`;
        assert.deepStrictEqual((yield* loadBoard).operations?.[0]?.queueWait, {
          running: 2,
          workerSlotsFull: true,
        });
        yield* sql`UPDATE factory_fleet_leases SET active=0, released_at_ms=1`;
        assert.isUndefined((yield* loadBoard).operations?.[0]?.queueWait);
        yield* sql`DELETE FROM factory_scheduler_slots`;
        let boardLookups = 0;
        const switched = yield* rpc
          .listWorkItems(
            { projectId: PROJECT_ALPHA, includeOperations: true },
            { ...PM_ALICE_SESSION, scopes: [AuthOrchestrationReadScope] },
          )
          .pipe(
            Effect.provideService(ProjectRolePort, {
              ...roles.service,
              resolveActor: (session) =>
                roles.service.resolveActor(++boardLookups === 1 ? session : OPERATOR_SESSION),
            }),
            Effect.flip,
          );
        assert.strictEqual(switched.reason, "not_permitted");
        for (const query of [
          loadBoard,
          rpc.listWorkItems(
            { includeOperations: true, inboxActorId: pm.actorId },
            PM_ALICE_SESSION,
          ),
        ]) {
          const expiredRead = yield* query.pipe(
            Effect.provideService(ProjectRolePort, {
              ...roles.service,
              canAccessProject: (check) =>
                check.action === "approve"
                  ? roles.service
                      .revokeRole(pm)
                      .pipe(Effect.andThen(roles.service.canAccessProject(check)))
                  : roles.service.canAccessProject(check),
            }),
            Effect.result,
          );
          assert.strictEqual(
            expiredRead._tag === "Failure" ? expiredRead.failure.reason : "returned history",
            "not_permitted",
            "Project membership expired while loading decisions",
          );
          yield* roles.service.setRole(pm);
          let readAllowed = true;
          const policyChanged = yield* query.pipe(
            Effect.provideService(ProjectRolePort, {
              ...roles.service,
              canAccessProject: (check) => {
                if (check.action === "approve") readAllowed = false;
                return !readAllowed && check.action === "read_request"
                  ? Effect.succeed(false)
                  : roles.service.canAccessProject(check);
              },
            }),
            Effect.match({
              onFailure: (error) => error.reason,
              onSuccess: () => "returned history",
            }),
          );
          assert.strictEqual(
            policyChanged,
            "not_permitted",
            "Read policy changed without a role change",
          );
        }
        const chatQueue = {
          projectId: PROJECT_ALPHA,
          includeOperations: true,
          controlsFor: pm.actorId,
        };
        for (const change of ["read policy", "account"] as const) {
          let changed = false;
          const response = yield* rpc.listWorkItems(chatQueue, PM_ALICE_SESSION).pipe(
            Effect.provideService(ProjectRolePort, {
              ...roles.service,
              resolveActor: (session) =>
                roles.service.resolveActor(
                  changed && change === "account" ? OPERATOR_SESSION : session,
                ),
              canAccessProject: (check) => {
                if (check.action === "steer") changed = true;
                return changed && change === "read policy" && check.action === "read_request"
                  ? Effect.succeed(false)
                  : roles.service.canAccessProject(check);
              },
            }),
            Effect.match({
              onFailure: (error) => error.reason,
              onSuccess: () => "returned history",
            }),
          );
          assert.strictEqual(response, "not_permitted", change + " changed during control lookup");
        }
        const projected = yield* rpc.listWorkItems(chatQueue, PM_ALICE_SESSION).pipe(
          Effect.provideService(ProjectRolePort, {
            ...roles.service,
            canAccessProject: (check) =>
              check.action === "manage_intake"
                ? Effect.succeed(false)
                : roles.service.canAccessProject(check),
          }),
        );
        assert.deepInclude(projected, {
          controls: {
            projectId: PROJECT_ALPHA,
            actorId: pm.actorId,
            canPoll: false,
            canSteer: true,
          },
        });
        assert.notProperty(pending, "controls");
        const readOnlyQueue = yield* rpc.listWorkItems(chatQueue, {
          ...PM_ALICE_SESSION,
          scopes: [AuthOrchestrationReadScope],
        });
        assert.deepInclude(readOnlyQueue, {
          controls: {
            projectId: PROJECT_ALPHA,
            actorId: pm.actorId,
            canPoll: false,
            canSteer: false,
          },
        });
        assert.strictEqual(pending.operations?.length, 1);
        assert.strictEqual(pending.operations?.[0]?.intake, "pending");
        assert.strictEqual(pending.operations?.[0]?.chatId, requestId);
        assert.strictEqual(pending.operations?.[0]?.requester, pm.actorId);
        yield* sql`UPDATE factory_intake_outbox SET payload_json=json_set(payload_json,'$.requiresWebVerifier',1)
          WHERE work_item_id=${manualAlpha.workItem.workItemId}`;
        const held = yield* loadBoard;
        assert.strictEqual(held.operations?.[0]?.verification, "blocked");
        assert.strictEqual(held.operations?.[0]?.requester, pm.actorId);
        assert.property(held.operations?.[0], "webVerifierHold");
        yield* sql`UPDATE factory_intake_outbox SET status='claimed',claimed_at_ms=0,attempts=1
          WHERE work_item_id=${manualAlpha.workItem.workItemId}`;
        assert.notProperty((yield* loadBoard).operations?.[0], "webVerifierHold");
        yield* TestClock.adjust(60_001);
        assert.property((yield* loadBoard).operations?.[0], "webVerifierHold");
        yield* sql`UPDATE factory_intake_outbox SET status='pending',claimed_at_ms=NULL,attempts=0,
          payload_json=json_remove(payload_json,'$.requiresWebVerifier')
          WHERE work_item_id=${manualAlpha.workItem.workItemId}`;
        yield* runRolesMigrations();
        yield* roles.service.setRole({ ...pm, role: "owner" });
        yield* roles.service.bindRequestProject(requestId, PROJECT_ALPHA);
        yield* sql`INSERT INTO factory_request_project_map VALUES (${requestId},${PROJECT_ALPHA},1)`;
        yield* sql`INSERT INTO factory_project_memberships(project_id,actor_id,role,updated_at_ms)
          VALUES (${PROJECT_ALPHA},'pm-alice','owner',1)`;
        assert.strictEqual((yield* loadBoard).operations?.[0]?.settlementRevision, 0);
        const readOnly = yield* rpc.listWorkItems(
          { projectId: PROJECT_ALPHA, includeOperations: true, source: "manual" },
          { ...PM_ALICE_SESSION, scopes: [AuthOrchestrationReadScope] },
        );
        assert.isNull(readOnly.operations?.[0]?.settlementRevision);
        const withoutIntake = yield* loadBoard.pipe(
          Effect.provideService(ProjectRolePort, {
            ...roles.service,
            canAccessProject: (check) =>
              check.action === "manage_intake"
                ? Effect.succeed(false)
                : roles.service.canAccessProject(check),
          }),
        );
        assert.isNull(withoutIntake.operations?.[0]?.settlementRevision);
        assert.strictEqual(withoutIntake.operations?.[0]?.intake, "pending");
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at='2026-12-11'`;
        assert.isNull((yield* loadBoard).operations?.[0]?.chatId);
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at=NULL`;
        const ticket = manualAlpha.workItem;
        yield* sql`UPDATE factory_work_items SET workflow_run_id='run-1' WHERE work_item_id=${ticket.workItemId}`;
        yield* sql`UPDATE factory_intake_outbox SET status='dispatched',dispatched_run_id='run-1' WHERE work_item_id=${ticket.workItemId}`;
        yield* sql`INSERT INTO factory_workflow_starter_runs (run_id,workflow_name,version,idempotency_key,project_id,status,started_at_ms)
          SELECT 'run-1',workflow_name,1,idempotency_key,project_id,'running',1 FROM factory_intake_outbox WHERE work_item_id=${ticket.workItemId}`;
        yield* sql`INSERT INTO factory_execution_correlations (correlation_id,project_id,request_id,pm_thread_id,pm_actor_id,outer_run_id,interpreted_run_id,status,created_at_ms,updated_at_ms)
          VALUES ('correlation-1',${PROJECT_ALPHA},${requestId},${requestId},'pm-alice','run-1','actual-run','running',1,2)`;
        yield* sql`INSERT INTO factory_steering_decisions(decision_id,request_id,card_json,state,opened_at)
          SELECT 'decision-'||v,${requestId},json_object('projectId',${PROJECT_ALPHA},'binding',json_object('intentRevision',v),
            'owner','alice','permittedActions',json_array('approve')),'open','2026-12-11' FROM (SELECT 0 AS v UNION ALL SELECT 1)`;
        yield* sql`INSERT INTO factory_org_request_budgets(request_id,budget_id,project_id,scope_id,max_cost_usd,spent_cost_usd,updated_at_ms)
          VALUES (${requestId},'budget',${PROJECT_ALPHA},'scope',20,4.32,5)`;
        const active = (yield* loadBoard).operations?.[0];
        assert.strictEqual(active?.approver, "alice");
        assert.strictEqual(active?.pendingApprovals, 1);
        assert.strictEqual(active?.runId, "actual-run");
        assert.strictEqual(active?.chatId, requestId);
        assert.strictEqual(active?.spendUsd, 4.32);
        yield* sql`UPDATE factory_intake_outbox SET status='claimed',dispatched_run_id=NULL,claimed_at_ms=1,attempts=1
          WHERE work_item_id=${ticket.workItemId}`;
        yield* sql`UPDATE factory_workflow_starter_runs SET status='pending' WHERE run_id='run-1'`;
        yield* sql`INSERT INTO factory_interpreter_runs(run_id,project_id,workflow_id,version,canonical_sha256,
          template_pins_json,node_ids_json,definition_snapshot_json,input_json,idempotency_key,status,
          current_node_id,completed_node_ids_json,execution_context_json,pinned_at_ms,started_at_ms,updated_at_ms)
          SELECT 'actual-run',project_id,workflow_name,version,${"a".repeat(64)},'{}','["build"]','{}','{}','build',
            'running','build','[]','{}',1,1,1 FROM factory_workflow_starter_runs WHERE run_id='run-1'`;
        yield* sql`INSERT INTO factory_dispatch_outbox(dispatch_id,correlation_id,node_id,step_id,attempt_id,
          provider_family,model,status,project_id,request_id,input_digest,thread_id,turn_id,created_at_ms,updated_at_ms)
          VALUES('dispatch','correlation-1','build','build','actual-run:build','codex','m','dispatched',
            ${PROJECT_ALPHA},${requestId},'digest','thread','original',1,1)`;
        yield* sql`CREATE TABLE orchestration_v2_projection_runs(run_id TEXT PRIMARY KEY,thread_id TEXT,status TEXT,payload_json TEXT,completed_at TEXT)`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES ('original','thread','cancelled','{}',NULL),
          ('resumed','thread','running','{"restartContinuationOfRunId":"original","userMessageId":"message:restart-continuation:original"}',NULL)`;
        const wait = rpc
          .listWorkItems({ projectId: PROJECT_ALPHA, includeOperations: true }, PM_ALICE_SESSION)
          .pipe(
            Effect.map(
              (board) =>
                board.operations?.find((op) => op.workItemId === polledItem.workItemId)?.queueWait,
            ),
          );
        assert.deepStrictEqual(yield* wait, { building });
        yield* sql`UPDATE factory_intake_outbox SET claimed_at_ms=59000 WHERE work_item_id=${ticket.workItemId}`;
        yield* sql`UPDATE orchestration_v2_projection_runs SET status='failed',completed_at='1970-01-01T00:01:00.000Z' WHERE run_id='resumed'`;
        assert.deepStrictEqual(yield* wait, { building });
        yield* sql`UPDATE factory_intake_outbox SET claimed_at_ms=60001 WHERE work_item_id=${ticket.workItemId}`;
        assert.isUndefined(yield* wait);
        yield* sql`UPDATE factory_intake_outbox SET claimed_at_ms=1 WHERE work_item_id=${ticket.workItemId}`;
        yield* sql`DELETE FROM factory_dispatch_outbox WHERE dispatch_id='dispatch'`;
        yield* sql`DELETE FROM factory_interpreter_runs WHERE run_id='actual-run'`;
        yield* sql`UPDATE factory_workflow_starter_runs SET status='pending',error_message='[budget_cap_reached]' WHERE run_id='run-1'`;
        yield* sql`INSERT INTO factory_org_project_budgets(project_id,budget_id,scope_id,max_turns,max_cost_usd,exceeded,exceeded_reason,updated_at_ms)
          VALUES (${PROJECT_BETA},'beta-limit','beta',1,10,1,'max_turns',6)`;
        assert.isNull((yield* loadBoard).operations?.[0]?.budgetHold);
        const store = yield* IntakeStorePort;
        const [heldClaim] = yield* sql<{ outbox_id: string }>`UPDATE factory_intake_outbox
          SET attempts=5 WHERE work_item_id=${ticket.workItemId} RETURNING outbox_id`;
        yield* sql`INSERT INTO factory_member_settings(project_id,actor_id,max_cost_usd)
          VALUES (${PROJECT_ALPHA},'pm-alice',0),(${PROJECT_BETA},'pm-alice',0)`;
        for (const [reason, scope, hold] of [
          ["Member spending limit reached for this project.", "member", "max_cost_usd"],
          [
            "Member budget is awaiting settlement of a previous turn.",
            "member",
            "settlement_pending",
          ],
          [
            "Budget reserved by another-turn. Reconcile that turn before retrying.",
            "request",
            "reserved",
          ],
        ] as const) {
          yield* sql`UPDATE factory_workflow_starter_runs
            SET error_message=${'Provider step "build" failed (budget_cap_reached): ' + reason}
            WHERE run_id='run-1'`;
          const waiting = yield* store.markOutboxFailed!({
            outboxId: IntakeOutboxId.make(heldClaim!.outbox_id),
            expectedClaimedAtMs: 1,
          });
          assert.strictEqual(waiting.status, "claimed", reason);
          assert.strictEqual(waiting.attempts, 4);
          const paused = (yield* loadBoard).operations?.[0];
          assert.deepInclude(paused, {
            budgetHold: hold,
            budgetHoldScope: scope,
            budgetHoldRunId: FactoryRunId.make("run-1"),
          });
          assert.notInclude(JSON.stringify(paused), "another-turn");
          if (hold === "max_cost_usd") {
            yield* sql`UPDATE factory_member_settings SET max_cost_usd=5 WHERE project_id=${PROJECT_ALPHA}`;
            assert.isNull((yield* loadBoard).operations?.[0]?.budgetHold);
            yield* sql`INSERT INTO factory_dispatch_outbox(dispatch_id,correlation_id,node_id,step_id,attempt_id,
              provider_family,model,status,project_id,request_id,billing_actor_id,input_digest,created_at_ms,updated_at_ms)
              VALUES('another-turn','correlation-1','older','step:older','actual-run:older','codex','m','reserved',
                ${PROJECT_ALPHA},${requestId},'pm-alice','other-digest',1,1)`;
          } else if (hold === "settlement_pending") {
            yield* sql`DELETE FROM factory_member_settings WHERE project_id=${PROJECT_ALPHA}`;
          }
          yield* sql`UPDATE factory_intake_outbox SET attempts=5 WHERE work_item_id=${ticket.workItemId}`;
        }
        yield* sql`DELETE FROM factory_dispatch_outbox WHERE dispatch_id='another-turn'`;
        assert.isNull((yield* loadBoard).operations?.[0]?.budgetHold);
        yield* sql`INSERT INTO factory_org_project_budgets(project_id,budget_id,scope_id,max_turns,max_cost_usd,exceeded,exceeded_reason,updated_at_ms)
          VALUES (${PROJECT_ALPHA},'alpha-limit','alpha',1,10,1,'max_turns',7)`;
        yield* sql`UPDATE factory_workflow_starter_runs
          SET error_message=${ManualPmPushPlugin.webVerifierRefusals.server} WHERE run_id='run-1'`;
        yield* sql`UPDATE factory_intake_outbox SET payload_json=json_set(payload_json,'$.requiresWebVerifier',1)
          WHERE work_item_id=${ticket.workItemId}`;
        const setupStopped = (yield* loadBoard).operations?.[0];
        assert.isNull(
          setupStopped?.budgetHold,
          "A different run used the project budget after setup failed",
        );
        assert.property(setupStopped, "webVerifierHold");
        yield* sql`INSERT INTO factory_steering_control_changes(mode,previous_mode,set_by,role,set_at,reason)
          VALUES ('freeze','open','pm-alice','owner','2026-12-12','test')`;
        for (const status of ["failed", "timed_out", "cancelled", "budget_exceeded"]) {
          yield* sql`UPDATE factory_execution_correlations SET status=${status} WHERE correlation_id='correlation-1'`;
          const terminal = (yield* loadBoard).operations?.[0];
          assert.strictEqual(terminal?.execution, status);
          assert.deepStrictEqual(
            [terminal?.webVerifierHold, terminal?.controlHold],
            [undefined, null],
            status,
          );
        }
        yield* sql`UPDATE factory_execution_correlations SET status='running' WHERE correlation_id='correlation-1'`;
        yield* sql`INSERT INTO factory_steering_control_changes(mode,previous_mode,set_by,role,set_at,reason)
          VALUES ('open','freeze','pm-alice','owner','2026-12-12','test')`;
        yield* sql`UPDATE factory_intake_outbox SET payload_json=json_remove(payload_json,'$.requiresWebVerifier')
          WHERE work_item_id=${ticket.workItemId}`;
        yield* sql`UPDATE factory_workflow_starter_runs
          SET error_message='Project budget reached [budget_cap_reached].' WHERE run_id='run-1'`;
        const paused = yield* store.markOutboxFailed!({
          outboxId: IntakeOutboxId.make(heldClaim!.outbox_id),
          expectedClaimedAtMs: 1,
        });
        assert.strictEqual(paused.status, "claimed", "A budget stop must survive the final retry");
        const claimTicket = store
          .claimPendingOutbox()
          .pipe(
            Effect.map((claims) =>
              claims.filter((claim) => claim.workItemId === ticket.workItemId),
            ),
          );
        assert.isEmpty(yield* claimTicket, "A budget stop must not spend retry attempts");
        assert.deepInclude((yield* loadBoard).operations?.[0], {
          budgetHold: "max_turns",
          budgetHoldScope: "project",
          budgetHoldRunId: FactoryRunId.make("run-1"),
          runId: FactoryRunId.make("actual-run"),
          spendUsd: 4.32,
          capUsd: 20,
        });
        yield* sql`UPDATE factory_org_request_budgets SET exceeded=1,exceeded_reason='max_cost_usd' WHERE request_id=${requestId}`;
        assert.deepInclude((yield* loadBoard).operations?.[0], {
          budgetHold: "max_cost_usd",
          budgetHoldScope: "request",
          budgetHoldRunId: FactoryRunId.make("run-1"),
        });
        yield* sql`UPDATE factory_execution_correlations SET status='budget_exceeded' WHERE correlation_id='correlation-1'`;
        assert.deepInclude(
          (yield* loadBoard).operations?.[0],
          {
            execution: "budget_exceeded",
            budgetHold: null,
            budgetHoldScope: null,
            budgetHoldRunId: null,
          },
          "A terminal run cannot resume automatically when the cap changes",
        );
        yield* sql`UPDATE factory_execution_correlations SET status='running' WHERE correlation_id='correlation-1'`;
        yield* sql`UPDATE factory_org_request_budgets SET exceeded=0,exceeded_reason=NULL WHERE request_id=${requestId}`;
        yield* sql`UPDATE factory_org_project_budgets SET exceeded=0,exceeded_reason=NULL WHERE project_id=${PROJECT_ALPHA}`;
        assert.isNull((yield* loadBoard).operations?.[0]?.budgetHold);
        assert.propertyVal((yield* loadBoard).operations![0]!, "budgetHoldRunId", null);
        assert.lengthOf(yield* claimTicket, 1);
        assert.isEmpty(yield* claimTicket);
        yield* sql`UPDATE factory_workflow_starter_runs SET status='running',error_message=NULL WHERE run_id='run-1'`;
        yield* sql`UPDATE factory_intake_outbox SET status='dispatched',dispatched_run_id='run-1' WHERE work_item_id=${ticket.workItemId}`;
        const findings = {
          decisionId: "gate:actual-run:findings:accept",
          requestId,
          projectId: PROJECT_ALPHA,
          stepId: "step:findings",
          sourceThreadId: requestId,
          title: "Accept these findings?",
          owner: "role:owner",
          requiredRole: "owner",
          permittedActions: ["approve", "reject"],
          scopeStepIds: ["step:findings"],
          binding: { intentRevision: 0, headRevision: null, build: null },
          supersedes: null,
        };
        yield* sql`INSERT INTO factory_interpreter_runs(run_id,project_id,workflow_id,version,canonical_sha256,
          template_pins_json,node_ids_json,definition_snapshot_json,input_json,idempotency_key,status,
          current_node_id,completed_node_ids_json,execution_context_json,pending_decision_id,pinned_at_ms,started_at_ms,updated_at_ms)
          VALUES ('actual-run',${PROJECT_ALPHA},'review',1,${"a".repeat(64)},'[]','["findings"]','{}','{}','review',
            'waiting_approval','findings','[]','{}',${findings.decisionId},1,1,1)`;
        yield* sql`UPDATE factory_steering_decisions SET state='closed'`;
        yield* sql`INSERT INTO factory_steering_decisions(decision_id,request_id,card_json,state,opened_at)
          VALUES (${findings.decisionId},${requestId},${JSON.stringify(findings)},'open','2026-12-12')`;
        yield* sql`UPDATE factory_intake_outbox SET payload_json=json_set(payload_json,
          '$.requiresMobileVerifier',1,'$.targetPlatforms',json_array('ios'))
          WHERE work_item_id=${ticket.workItemId}`;
        assert.deepInclude((yield* loadBoard).operations?.[0], {
          intake: "dispatched",
          run: "waiting_approval",
          verification: "blocked",
          mobileVerifierPlatform: "ios",
          mobileVerifierHold: "server",
        });
        yield* sql`UPDATE factory_intake_outbox SET payload_json=json_remove(payload_json,'$.requiresMobileVerifier')
          WHERE work_item_id=${ticket.workItemId}`;
        assert.notProperty((yield* loadBoard).operations?.[0], "mobileVerifierHold");
        yield* sql`UPDATE factory_interpreter_runs SET definition_snapshot_json=
          '{"nodes":[{"kind":"step","role":"builder"}]}' WHERE run_id='actual-run'`;
        assert.deepInclude(
          (yield* loadBoard).operations?.[0],
          {
            intake: "dispatched",
            run: "waiting_approval",
            verification: "blocked",
            mobileVerifierPlatform: "ios",
            mobileVerifierHold: "server",
          },
          "The pinned builder still needs iOS verification on pre-upgrade tickets",
        );
        yield* sql`UPDATE factory_intake_outbox SET payload_json=json_remove(payload_json,'$.targetPlatforms')
          WHERE work_item_id=${ticket.workItemId}`;
        for (const field of ["acceptedCriteria", "frozenCriteria"]) {
          yield* sql`UPDATE factory_interpreter_runs SET input_json=json_object(${field},json_array(json_object('platform','android')))
            WHERE run_id='actual-run'`;
          assert.strictEqual(
            (yield* loadBoard).operations?.[0]?.mobileVerifierPlatform,
            "android",
            field,
          );
        }
        yield* sql`UPDATE factory_interpreter_runs SET input_json='{"targetPlatforms":["web"]}' WHERE run_id='actual-run'`;
        assert.property((yield* loadBoard).operations?.[0], "webVerifierHold");
        yield* sql`UPDATE factory_intake_outbox SET payload_json=json_set(payload_json,
          '$.requiresWebVerifier',1,'$.targetPlatforms',json_array('web','ios')) WHERE work_item_id=${ticket.workItemId}`;
        assert.strictEqual(
          (yield* loadBoard).operations?.[0]?.mobileVerifierPlatform,
          "ios",
          "The web hint predates the mobile hint on mixed builds",
        );
        yield* sql`UPDATE factory_interpreter_runs SET input_json='{}' WHERE run_id='actual-run'`;
        yield* sql`UPDATE factory_intake_outbox SET payload_json=json_set(json_remove(payload_json,'$.requiresWebVerifier'),'$.targetPlatforms',json_array('ios'))
          WHERE work_item_id=${ticket.workItemId}`;
        yield* sql`UPDATE factory_interpreter_runs SET definition_snapshot_json=
          '{"nodes":[{"kind":"step","role":"refiner"}]}' WHERE run_id='actual-run'`;
        assert.notProperty((yield* loadBoard).operations?.[0], "mobileVerifierHold");
        yield* sql`UPDATE factory_interpreter_runs SET definition_snapshot_json=
          '{"nodes":[{"kind":"call","callTarget":{"workflowName":"design","version":1}}]}' WHERE run_id='actual-run'`;
        yield* sql`INSERT INTO factory_approval_wakeups(wakeup_id,decision_id,correlation_id,interpreted_run_id,
          gate_id,intent_revision,status,created_at_ms,last_error) VALUES ('legacy-wake',${findings.decisionId},
          'correlation-1','actual-run','accept',0,'pending',2,${"Resume: " + mobileRefusal("ios", "server")})`;
        assert.strictEqual(
          (yield* loadBoard).operations?.[0]?.mobileVerifierPlatform,
          "ios",
          "The approval retry recorded a nested builder refusal",
        );
        yield* sql`UPDATE factory_interpreter_runs SET pending_decision_id='gate:actual-run:next:other'
          WHERE run_id='actual-run'`;
        assert.notProperty((yield* loadBoard).operations?.[0], "mobileVerifierHold");
        yield* sql`UPDATE factory_interpreter_runs SET pending_decision_id=${findings.decisionId}
          WHERE run_id='actual-run'`;
        yield* sql`UPDATE factory_approval_wakeups SET intent_revision=1 WHERE wakeup_id='legacy-wake'`;
        assert.notProperty((yield* loadBoard).operations?.[0], "mobileVerifierHold");
        yield* sql`UPDATE factory_intake_outbox SET payload_json=json_set(payload_json,'$.targetPlatforms',json_array('web'))
          WHERE work_item_id=${ticket.workItemId}`;
        yield* sql`UPDATE factory_interpreter_runs SET input_json='{"targetPlatforms":["web"]}' WHERE run_id='actual-run'`;
        yield* sql`UPDATE factory_approval_wakeups SET last_error=${ManualPmPushPlugin.webVerifierRefusals.disabled}
          WHERE wakeup_id='legacy-wake'`;
        assert.notProperty((yield* loadBoard).operations?.[0], "webVerifierHold");
        yield* sql`UPDATE factory_approval_wakeups SET intent_revision=0 WHERE wakeup_id='legacy-wake'`;
        assert.property(
          (yield* loadBoard).operations?.[0],
          "webVerifierHold",
          "The approval retry recorded a nested web builder refusal",
        );
        yield* sql`SAVEPOINT verified_before_approval`;
        yield* sql`INSERT INTO factory_candidate_manifests(candidate_id,correlation_id,project_id,request_id,run_id,step_id,
          attempt_id,worker_id,lease_id,lease_fence,base_sha,head_sha,branch_name,workspace_path,build_id,build_digest,
          changed_paths_json,status,created_at_ms) VALUES ('previous-build','correlation-1',${PROJECT_ALPHA},${requestId},
          'actual-run','build','attempt','worker','lease',1,'base','head','branch','path','build','digest','[]','committed',10)`;
        yield* sql`UPDATE factory_candidate_jobs SET status='verified' WHERE candidate_id='previous-build'`;
        yield* sql`UPDATE factory_interpreter_runs SET status='running', current_node_id='followup' WHERE run_id='actual-run'`;
        yield* sql`UPDATE factory_intake_outbox SET payload_json=json_set(payload_json,
          '$.requiresWebVerifier',1) WHERE work_item_id=${ticket.workItemId}`;
        assert.property(
          (yield* loadBoard).operations?.[0],
          "webVerifierHold",
          "An earlier verified build does not clear the next step's verifier refusal",
        );
        for (const [revision, status] of [
          [1, "pending"],
          [0, "completed"],
        ] as const) {
          yield* sql`UPDATE factory_approval_wakeups SET intent_revision=${revision},status=${status}
            WHERE wakeup_id='legacy-wake'`;
          const previous = (yield* loadBoard).operations?.[0];
          assert.strictEqual(previous?.verification, "verified");
          assert.notProperty(previous, "webVerifierHold");
        }
        // The board applies the review's read-time verifier-settings check, without reading proof.
        yield* sql`CREATE TABLE factory_evidence_criteria(request_id TEXT, intent_revision INTEGER, platform TEXT)`;
        yield* sql`INSERT INTO factory_evidence_criteria VALUES (${requestId},0,'web')`;
        yield* sql`CREATE TABLE factory_plugins(name TEXT, version TEXT, kind TEXT)`;
        yield* sql`CREATE TABLE factory_plugin_project_bindings(project_id TEXT, plugin_name TEXT,
          config_json TEXT, enabled INTEGER)`;
        yield* sql`CREATE TABLE factory_candidate_verifier_presets(candidate_id TEXT, project_id TEXT,
          platform TEXT, digest TEXT)`;
        yield* sql`INSERT INTO factory_plugins VALUES ('web-verifier','1','verifier')`;
        yield* sql`INSERT INTO factory_plugin_project_bindings
          VALUES (${PROJECT_ALPHA},'web-verifier','{"platform":"web"}',1)`;
        yield* sql`INSERT INTO factory_candidate_verifier_presets
          VALUES ('previous-build',${PROJECT_ALPHA},'web','pinned-before-an-edit')`;
        const settingsChanged = (yield* loadBoard).operations?.[0];
        assert.propertyVal(settingsChanged, "verification", "blocked");
        assert.propertyVal(settingsChanged, "reverify", "settings_changed");
        yield* sql`UPDATE factory_plugin_project_bindings SET enabled=0`;
        assert.propertyVal((yield* loadBoard).operations?.[0], "reverify", "verifier_off");
        yield* sql`UPDATE factory_plugin_project_bindings SET enabled=1`;
        yield* pinCandidatePresets(sql, PROJECT_ALPHA, "previous-build");
        const repinned = (yield* loadBoard).operations?.[0];
        assert.propertyVal(repinned, "verification", "verified");
        assert.notProperty(repinned, "reverify");
        yield* sql`UPDATE factory_plugin_project_bindings SET config_json='{"platform":"web","v":2}'`;
        yield* sql`UPDATE factory_candidate_jobs SET status='pending' WHERE candidate_id='previous-build'`;
        assert.notProperty(
          (yield* loadBoard).operations?.[0],
          "reverify",
          "Only a verified build is offered to verify again",
        );
        yield* sql`UPDATE factory_candidate_jobs SET status='verified' WHERE candidate_id='previous-build'`;
        yield* sql`DROP TABLE factory_candidate_verifier_presets`;
        yield* sql`DROP TABLE factory_plugin_project_bindings`;
        yield* sql`DROP TABLE factory_plugins`;
        yield* sql`DROP TABLE factory_evidence_criteria`;
        yield* sql`UPDATE factory_approval_wakeups SET status='pending' WHERE wakeup_id='legacy-wake'`;
        yield* sql`INSERT INTO factory_dispatch_outbox(dispatch_id,correlation_id,node_id,step_id,attempt_id,
          provider_family,model,status,project_id,request_id,input_digest,turn_id,created_at_ms,updated_at_ms)
          VALUES('accepted','correlation-1','followup','step:followup','actual-run:followup','codex','m','dispatched',
            ${PROJECT_ALPHA},${requestId},'metered','accepted-turn',1,1)`;
        assert.notProperty((yield* loadBoard).operations?.[0], "webVerifierHold");
        yield* sql`UPDATE factory_candidate_jobs SET status='blocked' WHERE candidate_id='previous-build'`;
        yield* sql`UPDATE factory_approval_wakeups SET last_error=
          'Outcome and cost for accepted are unconfirmed. Reconcile this dispatch before starting another attempt.'
          WHERE wakeup_id='legacy-wake'`;
        const awaitingOutcome = (yield* loadBoard).operations?.[0];
        assert.propertyVal(awaitingOutcome, "dispatchHold", "outcome_unknown");
        assert.notProperty(awaitingOutcome, "webVerifierHold");
        yield* sql`UPDATE factory_approval_wakeups SET status='failed',completed_at_ms=42 WHERE wakeup_id='legacy-wake'`;
        const stoppedResume = (yield* loadBoard).operations?.[0];
        assert.propertyVal(stoppedResume, "approvalResumeFailedAtMs", 42);
        assert.notProperty(stoppedResume, "webVerifierHold");
        yield* sql`ROLLBACK TO verified_before_approval`;
        yield* sql`RELEASE verified_before_approval`;
        yield* sql`DELETE FROM factory_approval_wakeups WHERE wakeup_id='legacy-wake'`;
        yield* sql`UPDATE factory_interpreter_runs SET definition_snapshot_json='{}' WHERE run_id='actual-run'`;
        yield* sql`UPDATE factory_intake_outbox SET payload_json=json_set(payload_json,
          '$.requiresWebVerifier',1,'$.targetPlatforms',json_array('web')) WHERE work_item_id=${ticket.workItemId}`;
        assert.property((yield* loadBoard).operations?.[0], "webVerifierHold");
        yield* sql`UPDATE factory_intake_outbox SET payload_json=json_remove(payload_json,'$.requiresWebVerifier')
          WHERE work_item_id=${ticket.workItemId}`;
        const ownerInbox = rpc.listWorkItems(
          { includeOperations: true, inboxActorId: pm.actorId, source: "manual" },
          PM_ALICE_SESSION,
        );
        for (const query of [loadBoard, ownerInbox]) {
          const [operation] = (yield* query).operations ?? [];
          assert.strictEqual(operation?.pendingApprovals, 1, "Missing open findings decision");
          assert.strictEqual(operation?.approver, findings.owner);
          assert.strictEqual(operation?.approvalOpenedAtMs, Date.parse("2026-12-12"));
          const demoted = yield* query.pipe(
            Effect.provideService(ProjectRolePort, {
              ...roles.service,
              canAccessProject: (check) =>
                check.action === "approve"
                  ? roles.service
                      .revokeRole({ ...pm, role: "owner" })
                      .pipe(Effect.andThen(roles.service.canAccessProject(check)))
                  : roles.service.canAccessProject(check),
            }),
          );
          assert.strictEqual(
            demoted.operations?.[0]?.pendingApprovals,
            0,
            "A PM who lost ownership cannot accept owner-only findings",
          );
          yield* roles.service.setRole(owner);
          const lostRead = yield* query.pipe(
            Effect.provideService(ProjectRolePort, {
              ...roles.service,
              canAccessProject: (check) => {
                if (check.action === "approve")
                  return roles.service.revokeRole(owner).pipe(Effect.as(false));
                if (check.action === "read_request")
                  return roles.service
                    .resolveActor(PM_ALICE_SESSION)
                    .pipe(
                      Effect.map(
                        (actor) =>
                          Option.isSome(actor) &&
                          !!actor.value.rolesByProject[check.projectId]?.includes("owner"),
                      ),
                    );
                return roles.service.canAccessProject(check);
              },
            }),
            Effect.result,
          );
          assert.strictEqual(
            lostRead._tag === "Failure" ? lostRead.failure.reason : "returned history",
            "not_permitted",
            "The remaining role cannot read project history under owner-only policy",
          );
          yield* roles.service.setRole({ ...pm, role: "owner" });
        }
        const lateDemotion = yield* rpc.listWorkItems(chatQueue, PM_ALICE_SESSION).pipe(
          Effect.provideService(ProjectRolePort, {
            ...roles.service,
            canAccessProject: (check) =>
              check.action === "steer"
                ? roles.service.revokeRole(owner).pipe(Effect.as(true))
                : roles.service.canAccessProject(check),
          }),
          Effect.match({
            onFailure: (error) => error.reason,
            onSuccess: (history) =>
              history.operations?.find((op) => op.requestId === requestId)?.pendingApprovals,
          }),
        );
        assert.strictEqual(lateDemotion, "not_permitted", "Stale owner-only review in chat");
        yield* roles.service.setRole(owner);
        const readOnlyBoard = rpc.listWorkItems(
          { projectId: PROJECT_ALPHA, includeOperations: true, source: "manual" },
          { ...PM_ALICE_SESSION, scopes: [AuthOrchestrationReadScope] },
        );
        yield* roles.service.setRole({ ...pm, projectId: PROJECT_BETA, role: "owner" });
        yield* roles.service.revokeRole({ ...pm, role: "owner" });
        const developer = { ...pm, role: "developer" as const };
        yield* roles.service.setRole(developer);
        yield* sql`UPDATE factory_steering_decisions SET card_json=json_set(card_json,
          '$.requiredRole','pm','$.owner','role:pm') WHERE decision_id=${findings.decisionId}`;
        for (const query of [loadBoard, ownerInbox]) {
          const changed = yield* query.pipe(
            Effect.provideService(ProjectRolePort, {
              ...roles.service,
              canAccessProject: (check) =>
                roles.service
                  .canAccessProject(check)
                  .pipe(
                    Effect.tap(() =>
                      check.action === "approve" && check.projectId === PROJECT_ALPHA
                        ? roles.service.revokeRole(pm)
                        : Effect.void,
                    ),
                  ),
            }),
          );
          assert.strictEqual(
            changed.operations?.find((row) => row.projectId === PROJECT_ALPHA)?.pendingApprovals,
            0,
            "A remaining developer role does not preserve the PM's approval permission",
          );
          yield* roles.service.setRole(pm);
        }
        yield* roles.service.revokeRole(developer);
        yield* sql`UPDATE factory_steering_decisions SET card_json=${JSON.stringify(findings)}
          WHERE decision_id=${findings.decisionId}`;
        for (const query of [loadBoard, ownerInbox, readOnlyBoard]) {
          const operation = (yield* query).operations?.find(
            (row) => row.projectId === PROJECT_ALPHA,
          );
          assert.strictEqual(operation?.pendingApprovals, 0);
          assert.isNull(operation?.approver);
          assert.isNull(operation?.approvalOpenedAtMs);
        }
        yield* roles.service.setRole({ ...pm, role: "owner" });
        yield* roles.service.revokeRole({ ...pm, projectId: PROJECT_BETA, role: "owner" });
        assert.strictEqual((yield* readOnlyBoard).operations?.[0]?.pendingApprovals, 0);
        for (const globalOperator of [true, false]) {
          roles.registerPrincipal({
            subject: PM_ALICE_SESSION.subject,
            actorId: pm.actorId,
            displayName: "PM Alice",
            globalOperator,
          });
          if (globalOperator) {
            const operatorQueue = yield* rpc.listWorkItems(
              { ...chatQueue, projectId: PROJECT_BETA },
              PM_ALICE_SESSION,
            );
            assert.deepInclude(operatorQueue, {
              controls: {
                projectId: PROJECT_BETA,
                actorId: pm.actorId,
                canPoll: true,
                canSteer: true,
              },
            });
          }
          const deniedApproval = yield* loadBoard.pipe(
            Effect.provideService(ProjectRolePort, {
              ...roles.service,
              canAccessProject: (check) =>
                check.action === "approve"
                  ? Effect.succeed(false)
                  : roles.service.canAccessProject(check),
            }),
          );
          assert.strictEqual(
            deniedApproval.operations?.[0]?.pendingApprovals,
            0,
            "Approval disabled by project policy",
          );
        }
        yield* sql`UPDATE factory_request_project_map SET project_id=${PROJECT_BETA} WHERE request_id=${requestId}`;
        assert.strictEqual((yield* loadBoard).operations?.[0]?.pendingApprovals, 0);
        yield* sql`UPDATE factory_request_project_map SET project_id=${PROJECT_ALPHA} WHERE request_id=${requestId}`;
        yield* sql`UPDATE factory_steering_decisions SET card_json=json_remove(card_json,'$.requiredRole') WHERE decision_id=${findings.decisionId}`;
        assert.strictEqual((yield* loadBoard).operations?.[0]?.pendingApprovals, 0);
        yield* sql`UPDATE factory_interpreter_runs SET definition_snapshot_json=
          '{"nodes":[{"kind":"approval_gate","nodeId":"findings","approvalGate":{"gateId":"accept","requiredRole":"owner"}}]}'`;
        assert.strictEqual((yield* loadBoard).operations?.[0]?.pendingApprovals, 1);
        yield* sql`UPDATE factory_interpreter_runs SET definition_snapshot_json=json_insert(
          definition_snapshot_json,'$.nodes[#]',json_extract(definition_snapshot_json,'$.nodes[0]'))`;
        for (const query of [loadBoard, ownerInbox]) {
          const [ambiguous] = (yield* query).operations ?? [];
          assert.strictEqual(
            ambiguous?.pendingApprovals,
            0,
            "Two matching approval gates cannot be settled",
          );
          assert.isNull(ambiguous?.approver);
        }
        yield* sql`UPDATE factory_interpreter_runs SET definition_snapshot_json=json_remove(definition_snapshot_json,'$.nodes[1]')`;
        yield* sql`UPDATE factory_steering_decisions SET superseded_by='replacement' WHERE decision_id=${findings.decisionId}`;
        assert.strictEqual((yield* loadBoard).operations?.[0]?.pendingApprovals, 0);
        yield* sql`UPDATE factory_steering_decisions SET superseded_by=NULL,state='closed' WHERE decision_id=${findings.decisionId}`;
        assert.strictEqual((yield* ownerInbox).operations?.[0]?.pendingApprovals, 0);
        yield* sql`UPDATE factory_execution_correlations SET outer_run_id='run-2',status='merged'`;
        const superseded = (yield* loadBoard).operations?.[0];
        assert.strictEqual(superseded?.execution, "superseded");
        assert.strictEqual(superseded?.pendingApprovals, 0);
        assert.isNull(superseded?.spendUsd);
        assert.isNull(superseded?.runId);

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

  it.effect(
    "returns open work oldest first in the cross-project inbox past 200 finished items",
    () => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const pluginHostLayer = Layer.succeed(
        PluginHostPort,
        PluginHostPort.of(makeFakePluginHost()),
      );
      const roles = makeFakeProjectRoleStore();
      const rolesLayer = Layer.succeed(ProjectRolePort, ProjectRolePort.of(roles.service));
      const storeLayer = IntakeStore.layer.pipe(Layer.provide(sqlite));
      const registryLayer = IntakePluginRegistry.layerWith({
        initialAdapters: [ManualPmPushPlugin.manualPmPushPlugin],
      }).pipe(Layer.provide(pluginHostLayer));
      const manualLayer = ManualPmPushPlugin.layer.pipe(
        Layer.provide(Layer.mergeAll(storeLayer, PayloadRedactor.layer)),
      );
      const pollerLayer = IntakePollerScheduler.layer.pipe(
        Layer.provide(
          Layer.mergeAll(storeLayer, registryLayer, PayloadRedactor.layer, pluginHostLayer),
        ),
      );
      const rpcLayer = layer.pipe(
        Layer.provide(Layer.mergeAll(storeLayer, manualLayer, pollerLayer, rolesLayer, sqlite)),
      );
      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runIntakeMigrations();
        yield* runWorkflowCompositionMigrations();
        yield* runInterpreterMigrations();
        yield* runFactoryExecutionMigrations();
        yield* runFactorySteeringMigrations();
        yield* runOrgPolicyMigrations();
        yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, payload_json TEXT, deleted_at TEXT)`;
        const operator = SteeringAuthorId.make("op-root");
        roles.registerPrincipal({
          subject: OPERATOR_SESSION.subject,
          actorId: operator,
          displayName: "Op",
        });
        for (const projectId of [PROJECT_ALPHA, PROJECT_BETA])
          yield* roles.service.setRole({ projectId, actorId: operator, role: "operator" });
        const item = (id: string, projectId: ProjectId, createdAtMs: number, run: string | null) =>
          sql`INSERT INTO factory_work_items(work_item_id,project_id,source,incident_key,occurrence_key,
          trigger_kind,idempotency_key,redacted_summary,payload_digest_sha256,redacted_field_count,severity,
          first_seen_at_ms,last_seen_at_ms,occurrence_count,workflow_run_id,request_id,created_at_ms,updated_at_ms)
          VALUES (${id},${projectId},'manual',${id},'first','manual',${`key-${id}`},'summary',
            ${"a".repeat(64)},0,'high',1,1,1,${run},${`req-${id}`},${createdAtMs},${createdAtMs})`;
        const correlation = (id: string, projectId: ProjectId, status: string) =>
          sql`INSERT INTO factory_execution_correlations(correlation_id,project_id,request_id,pm_thread_id,
          outer_run_id,interpreted_run_id,status,created_at_ms,updated_at_ms)
          VALUES (${`corr-${id}`},${projectId},${`req-${id}`},${`req-${id}`},${`outer-${id}`},
            ${`run-${id}`},${status},1,1)`;
        yield* item("open-old", PROJECT_ALPHA, 1, null);
        const finished = [
          "merged",
          "cancelled",
          "failed",
          "timed_out",
          "budget_exceeded",
          "superseded",
        ];
        for (let index = 0; index < 201; index++) {
          const id = `done-${index}`;
          const projectId = index % 2 ? PROJECT_BETA : PROJECT_ALPHA;
          yield* item(id, projectId, 10 + index, `outer-${id}`);
          yield* correlation(id, projectId, finished[index % finished.length]!);
        }
        yield* item("blocked-new", PROJECT_BETA, 10_000, "outer-blocked-new");
        yield* correlation("blocked-new", PROJECT_BETA, "running");
        // A correction keeps the request ID; its correlation moves to the successor's run.
        yield* item("fix", PROJECT_ALPHA, 9_000, "outer-fix");
        yield* item("fix-first", PROJECT_ALPHA, 5, "outer-fix-first");
        yield* sql`UPDATE factory_work_items SET request_id='req-fix' WHERE work_item_id='fix-first'`;
        yield* correlation("fix", PROJECT_ALPHA, "running");

        const rpc = yield* IntakeRpc;
        const inbox = yield* rpc.listWorkItems(
          { includeOperations: true, inboxActorId: operator, limit: 201 },
          OPERATOR_SESSION,
        );
        assert.deepStrictEqual(
          inbox.workItems.map((workItem) => workItem.workItemId),
          ["open-old", "fix", "blocked-new"],
        );
        yield* sql`UPDATE factory_work_items SET redacted_summary='Secure checkout' WHERE work_item_id='done-0'`;
        yield* sql`UPDATE factory_execution_correlations SET merge_commit_sha=${"a".repeat(40)}, local_delivery='{}' WHERE request_id='req-done-0'`;
        const history = yield* rpc.listWorkItems(
          {
            includeOperations: true,
            historyActorId: operator,
            historySearch: "checkout secure",
            limit: 2,
          },
          OPERATOR_SESSION,
        );
        assert.lengthOf(history.workItems, 2);
        assert.strictEqual(history.workItems[0]?.workItemId, "done-0");
        assert.strictEqual(
          history.operations?.find((op) => op.workItemId === "done-0")?.execution,
          "merged",
        );
        const alpha = yield* rpc.listWorkItems(
          { projectId: PROJECT_ALPHA, includeOperations: true, limit: 2 },
          OPERATOR_SESSION,
        );
        assert.strictEqual(
          alpha.operations?.find((op) => op.workItemId === "fix")?.execution,
          "running",
        );
        const all = yield* (yield* IntakeStorePort).listWorkItems({ projectId: PROJECT_ALPHA });
        assert.isTrue(
          all.some((workItem) => workItem.workItemId === "fix-first"),
          "The project board still lists the replaced run",
        );
        // A project board is not an inbox: it still lists finished work, newest first.
        const board = yield* rpc.listWorkItems(
          { projectId: PROJECT_BETA, includeOperations: true, limit: 3 },
          OPERATOR_SESSION,
        );
        assert.deepStrictEqual(
          board.workItems.map((workItem) => workItem.workItemId),
          ["blocked-new", "done-199", "done-197"],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(sqlite, rolesLayer, storeLayer, manualLayer, pollerLayer, rpcLayer),
        ),
      );
    },
  );

  it.effect("shows a build that fails to start as failed, with the reason for owners", () => {
    const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
    const pluginHostLayer = Layer.succeed(PluginHostPort, PluginHostPort.of(makeFakePluginHost()));
    const roles = makeFakeProjectRoleStore();
    const rolesLayer = Layer.succeed(ProjectRolePort, ProjectRolePort.of(roles.service));
    const storeLayer = IntakeStore.layer.pipe(Layer.provide(sqlite));
    const registryLayer = IntakePluginRegistry.layerWith({
      initialAdapters: [ManualPmPushPlugin.manualPmPushPlugin],
    }).pipe(Layer.provide(pluginHostLayer));
    const manualLayer = ManualPmPushPlugin.layer.pipe(
      Layer.provide(Layer.mergeAll(storeLayer, PayloadRedactor.layer)),
    );
    const pollerLayer = IntakePollerScheduler.layer.pipe(
      Layer.provide(
        Layer.mergeAll(storeLayer, registryLayer, PayloadRedactor.layer, pluginHostLayer),
      ),
    );
    const rpcLayer = layer.pipe(
      Layer.provide(Layer.mergeAll(storeLayer, manualLayer, pollerLayer, rolesLayer, sqlite)),
    );
    const reason =
      "Setup required: publish factory.intake.triage in this project before starting intake.";
    const starterLayer = Layer.succeed(WorkflowStarterPort, {
      startWorkflow: () =>
        Effect.fail(new WorkflowStarterError({ reason: "not_found", message: reason })),
      invokeChildWorkflow: () => Effect.die("unused"),
      cancelRun: () => Effect.die("unused"),
    } as unknown as WorkflowStarterPort["Service"]);
    const workerLayer = IntakeOutboxWorker.layer.pipe(
      Layer.provide(Layer.mergeAll(storeLayer, starterLayer)),
    );
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runIntakeMigrations();
      yield* runWorkflowCompositionMigrations();
      yield* runInterpreterMigrations();
      yield* runFactoryExecutionMigrations();
      yield* runFactorySteeringMigrations();
      yield* runOrgPolicyMigrations();
      yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, payload_json TEXT, deleted_at TEXT)`;
      const owner = SteeringAuthorId.make("owner-olga");
      const pm = SteeringAuthorId.make("pm-alice");
      const ownerSession = { ...PM_ALICE_SESSION, subject: "user:owner-olga" };
      roles.registerPrincipal({
        subject: ownerSession.subject,
        actorId: owner,
        displayName: "Olga",
      });
      roles.registerPrincipal({
        subject: PM_ALICE_SESSION.subject,
        actorId: pm,
        displayName: "Alice",
      });
      yield* roles.service.setRole({ projectId: PROJECT_ALPHA, actorId: owner, role: "owner" });
      yield* roles.service.setRole({ projectId: PROJECT_ALPHA, actorId: pm, role: "pm" });
      yield* sql`INSERT INTO factory_work_items(work_item_id,project_id,source,incident_key,occurrence_key,
        trigger_kind,idempotency_key,redacted_summary,payload_digest_sha256,redacted_field_count,severity,
        first_seen_at_ms,last_seen_at_ms,occurrence_count,workflow_run_id,request_id,created_at_ms,updated_at_ms)
        VALUES ('wi-start',${PROJECT_ALPHA},'manual','incident','first','manual','key-start','summary',
          ${"a".repeat(64)},0,'high',1,1,1,NULL,'req-start',1,1)`;
      yield* sql`INSERT INTO factory_intake_outbox(outbox_id,work_item_id,project_id,idempotency_key,workflow_name,
        workflow_version,payload_json,status,attempts,claimed_at_ms,dispatched_run_id,created_at_ms,updated_at_ms)
        VALUES ('outbox-start','wi-start',${PROJECT_ALPHA},'key-start','factory.intake.triage',1,'{}',
          'pending',0,NULL,NULL,1,1)`;
      const rpc = yield* IntakeRpc;
      const worker = yield* IntakeOutboxWorker.IntakeOutboxWorker;
      const ticket = (session: C2RpcSession) =>
        rpc
          .listWorkItems({ projectId: PROJECT_ALPHA, includeOperations: true }, session)
          .pipe(Effect.map((board) => board.operations?.[0]));

      yield* worker.drainOnce();
      assert.deepInclude(yield* ticket(ownerSession), {
        intake: "retry_pending",
        startError: reason,
      });
      const pmView = yield* ticket(PM_ALICE_SESSION);
      assert.strictEqual(pmView?.intake, "retry_pending");
      assert.isNotOk(pmView?.startError, "Only owners see the server's start error");

      for (let attempt = 2; attempt <= 5; attempt++) {
        yield* TestClock.adjust("61 seconds");
        yield* worker.drainOnce();
      }
      assert.deepInclude(yield* ticket(ownerSession), {
        intake: "failed",
        attempts: 5,
        startError: reason,
      });
      assert.isNotOk((yield* ticket(PM_ALICE_SESSION))?.startError);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          sqlite,
          rolesLayer,
          storeLayer,
          manualLayer,
          pollerLayer,
          rpcLayer,
          workerLayer,
        ),
      ),
    );
  });

  const restartLayers = () => {
    const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
    const pluginHostLayer = Layer.succeed(PluginHostPort, PluginHostPort.of(makeFakePluginHost()));
    const roles = makeFakeProjectRoleStore();
    const rolesLayer = Layer.succeed(ProjectRolePort, ProjectRolePort.of(roles.service));
    const storeLayer = IntakeStore.layer.pipe(Layer.provide(sqlite));
    const auditLayer = AuditLogStore.layer.pipe(Layer.provide(sqlite));
    const registryLayer = IntakePluginRegistry.layerWith({
      initialAdapters: [ManualPmPushPlugin.manualPmPushPlugin],
    }).pipe(Layer.provide(pluginHostLayer));
    const manualLayer = ManualPmPushPlugin.layer.pipe(
      Layer.provide(Layer.mergeAll(storeLayer, PayloadRedactor.layer)),
    );
    const pollerLayer = IntakePollerScheduler.layer.pipe(
      Layer.provide(
        Layer.mergeAll(storeLayer, registryLayer, PayloadRedactor.layer, pluginHostLayer),
      ),
    );
    const rpcLayer = layer.pipe(
      Layer.provide(
        Layer.mergeAll(storeLayer, manualLayer, pollerLayer, rolesLayer, sqlite, auditLayer),
      ),
    );
    return {
      sqlite,
      roles,
      rolesLayer,
      storeLayer,
      manualLayer,
      pollerLayer,
      rpcLayer,
      auditLayer,
    };
  };

  it.effect("waits for a feature advance to release before applying one paid rebuild", () => {
    const { sqlite, roles, rpcLayer } = restartLayers();
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runIntakeMigrations();
      yield* runWorkflowCompositionMigrations();
      yield* runInterpreterMigrations();
      yield* runFactoryExecutionMigrations();
      yield* runFactorySteeringMigrations();
      yield* runComplianceMigrations();
      yield* runFactoryFeatureMigrations();
      const projectId = ProjectId.make("p");
      const actorId = SteeringAuthorId.make("owner");
      roles.registerPrincipal({ subject: PM_ALICE_SESSION.subject, actorId, displayName: "Owner" });
      yield* roles.service.setRole({ projectId, actorId, role: "owner" });
      yield* sql`INSERT INTO factory_builds_switches VALUES('server',1,'owner',1),('project:p',1,'owner',1)`;
      yield* sql`INSERT INTO factory_work_items(work_item_id, project_id, source, incident_key,
        occurrence_key, trigger_kind, idempotency_key, redacted_summary, payload_digest_sha256,
        redacted_field_count, severity, first_seen_at_ms, last_seen_at_ms, occurrence_count,
        workflow_run_id, request_id, created_at_ms, updated_at_ms)
        VALUES ('wi','p','manual','wi','first','manual','key','summary',${"a".repeat(64)},0,'high',1,1,1,NULL,'req',1,1)`;
      yield* sql`INSERT INTO factory_intake_outbox(outbox_id, work_item_id, project_id, idempotency_key,
        workflow_name, workflow_version, payload_json, status, attempts, claimed_at_ms, dispatched_run_id,
        created_at_ms, updated_at_ms)
        VALUES ('out','wi','p','key','wf',1,'{}','pending',1,NULL,NULL,1,1)`;
      yield* sql`INSERT INTO factory_workflow_starter_runs(run_id, workflow_name, version,
        idempotency_key, project_id, status, started_at_ms)
        VALUES ('run','wf',1,'key','p','pending',1),
          ('child','wf',1,'key-child','p','completed',1)`;
      yield* sql`INSERT INTO factory_execution_correlations(correlation_id, project_id, request_id,
        outer_run_id, interpreted_run_id, status, created_at_ms, updated_at_ms)
        VALUES ('corr','p','req','run','interp','running',1,1)`;
      yield* sql`INSERT INTO factory_feature_runs(feature_id, project_id, request_id, plan_json,
        active_run_id, base_sha, selected, progress_json)
        VALUES ('f','p','req','[]','run','base',1,'[{"id":"A","revision":1,"state":"verified"}]')`;
      yield* sql`INSERT INTO factory_feature_children(child_key, feature_id, project_id, ticket_id,
        revision, ordinal, request_id, workflow_name, ticket_digest, depends_on_json, content_json,
        status, run_id, created_at_ms, updated_at_ms)
        VALUES ('k','f','p','A',1,0,'freq:a','wf',${"a".repeat(64)},'[]','{}','dispatched','child',1,1)`;

      const rpc = yield* IntakeRpc;
      const rebuild = rpc
        .restartWorkItem(
          {
            projectId,
            workItemId: WorkItemId.make("wi"),
            feature: { id: "f", generation: 0, ticketId: "A" },
          },
          PM_ALICE_SESSION,
        )
        .pipe(Effect.result);
      yield* sql`INSERT INTO factory_feature_advance_holds VALUES ('f','scheduler',9000000000000,0)`;
      const timedOut = yield* Effect.forkChild(rebuild);
      yield* TestClock.adjust(2500);
      const refusal = yield* Fiber.join(timedOut);
      assert.strictEqual(
        refusal._tag === "Failure" && refusal.failure.message,
        "Refresh the board and check the current feature before rebuilding.",
      );
      const first = yield* Effect.forkChild(rebuild);
      const duplicate = yield* Effect.forkChild(rebuild);
      yield* TestClock.adjust(100);
      assert.isUndefined(first.pollUnsafe());
      assert.isUndefined(duplicate.pollUnsafe());
      yield* sql`DELETE FROM factory_feature_advance_holds WHERE holder='scheduler'`;
      yield* TestClock.adjust(500);
      assert.sameMembers(
        [(yield* Fiber.join(first))._tag, (yield* Fiber.join(duplicate))._tag],
        ["Success", "Failure"],
      );
      assert.lengthOf(yield* sql`SELECT seq FROM factory_audit_log WHERE entity_id='wi'`, 1);
      assert.strictEqual((yield* rebuild)._tag, "Failure");
      assert.deepStrictEqual(
        yield* sql`SELECT generation, json_array_length(corrections) AS n FROM factory_feature_runs`,
        [{ generation: 1, n: 1 }],
      );
    }).pipe(Effect.provide(Layer.merge(sqlite, rpcLayer)));
  });

  it.effect("starts a failed build again once, only for an owner, and audits it", () => {
    const {
      sqlite,
      roles,
      rolesLayer,
      storeLayer,
      manualLayer,
      pollerLayer,
      rpcLayer,
      auditLayer,
    } = restartLayers();
    const started: Array<string> = [];
    let starterFails = true;
    const starterLayer = Layer.succeed(WorkflowStarterPort, {
      startWorkflow: (input: { idempotencyKey: string }) => {
        started.push(input.idempotencyKey);
        return starterFails
          ? Effect.fail(new WorkflowStarterError({ reason: "engine", message: "Builder offline." }))
          : Effect.succeed({ runId: FactoryRunId.make("run-1"), deduplicated: false });
      },
      invokeChildWorkflow: () => Effect.die("unused"),
      cancelRun: () => Effect.die("unused"),
    } as unknown as WorkflowStarterPort["Service"]);
    const workerLayer = IntakeOutboxWorker.layer.pipe(
      Layer.provide(Layer.mergeAll(storeLayer, starterLayer)),
    );
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runIntakeMigrations();
      yield* runWorkflowCompositionMigrations();
      yield* runInterpreterMigrations();
      yield* runFactoryExecutionMigrations();
      yield* runFactorySteeringMigrations();
      yield* runOrgPolicyMigrations();
      yield* runComplianceMigrations();
      yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, payload_json TEXT, deleted_at TEXT)`;
      const sessions = Object.fromEntries(
        (["owner", "pm", "developer", "operator"] as const).map((role) => {
          const actorId = SteeringAuthorId.make(`${role}-actor`);
          const session = { ...PM_ALICE_SESSION, subject: `user:${role}` };
          roles.registerPrincipal({ subject: session.subject, actorId, displayName: role });
          return [role, { session, actorId, role }];
        }),
      );
      for (const { actorId, role } of Object.values(sessions))
        yield* roles.service.setRole({ projectId: PROJECT_ALPHA, actorId, role });
      const owner = sessions.owner!.session;
      for (const [id, status, attempts] of [
        ["wi-start", "pending", 0],
        ["wi-queued", "dispatched", 1],
      ] as const) {
        yield* sql`INSERT INTO factory_work_items(work_item_id,project_id,source,incident_key,occurrence_key,
          trigger_kind,idempotency_key,redacted_summary,payload_digest_sha256,redacted_field_count,severity,
          first_seen_at_ms,last_seen_at_ms,occurrence_count,workflow_run_id,request_id,created_at_ms,updated_at_ms)
          VALUES (${id},${PROJECT_ALPHA},'manual',${id},'first','manual',${`key-${id}`},'summary',
            ${"a".repeat(64)},0,'high',1,1,1,NULL,'req-start',1,1)`;
        yield* sql`INSERT INTO factory_intake_outbox(outbox_id,work_item_id,project_id,idempotency_key,workflow_name,
          workflow_version,payload_json,status,attempts,claimed_at_ms,dispatched_run_id,created_at_ms,updated_at_ms)
          VALUES (${`outbox-${id}`},${id},${PROJECT_ALPHA},${`key-${id}`},'factory.intake.triage',1,'{}',
            ${status},${attempts},NULL,NULL,${id === "wi-start" ? 1 : 2},1)`;
      }
      const rpc = yield* IntakeRpc;
      const worker = yield* IntakeOutboxWorker.IntakeOutboxWorker;
      const restart = (workItemId: string, session: C2RpcSession = owner) =>
        rpc
          .restartWorkItem(
            { projectId: PROJECT_ALPHA, workItemId: WorkItemId.make(workItemId) },
            session,
          )
          .pipe(Effect.result);
      const outbox = () =>
        sql<{
          status: string;
          attempts: number;
          idempotency_key: string;
          dispatched_run_id: string | null;
          claimed_at_ms: number | null;
          last_error: string | null;
        }>`
          SELECT status, attempts, idempotency_key, dispatched_run_id, claimed_at_ms, last_error
          FROM factory_intake_outbox WHERE outbox_id='outbox-wi-start'`.pipe(
          Effect.map(([row]) => row),
        );
      const refusal = (result: { _tag: string; failure?: unknown }) =>
        result._tag === "Failure" ? (result.failure as { reason: string }).reason : "succeeded";
      const auditRows = () =>
        sql<{
          actor_id: string;
          category: string;
          entity_id: string;
          project_id: string;
          summary: string;
          created_at_ms: number;
        }>`
          SELECT actor_id, category, entity_id, project_id, summary, created_at_ms
          FROM factory_audit_log ORDER BY seq`;

      // Failed to start: five refused admissions dead-letter the row.
      yield* worker.drainOnce();
      for (let attempt = 2; attempt <= 5; attempt++) {
        yield* TestClock.adjust("61 seconds");
        yield* worker.drainOnce();
      }
      assert.deepInclude(yield* outbox(), { status: "failed", attempts: 5 });
      const offered = (session: C2RpcSession) =>
        rpc
          .listWorkItems({ projectId: PROJECT_ALPHA, includeOperations: true }, session)
          .pipe(
            Effect.map((board) =>
              board.operations?.map((op) => [op.workItemId, op.restartable ?? null]),
            ),
          );
      const destinations = (session: C2RpcSession) =>
        rpc
          .listWorkItems({ projectId: PROJECT_ALPHA, includeOperations: true }, session)
          .pipe(Effect.map((board) => board.operations?.map((op) => op.restartsOn)));
      // Only someone who can restart it learns which computer would get the project's files.
      assert.sameMembers((yield* destinations(owner))!, [null, undefined]);
      assert.sameMembers((yield* destinations(sessions.pm!.session))!, [undefined, undefined]);
      yield* runFleetMigrations();
      yield* sql`INSERT INTO factory_builder_choices VALUES(${PROJECT_ALPHA},'chosen','Workshop','{}')`;
      assert.sameMembers((yield* destinations(owner))!, ["Workshop", undefined]);
      yield* sql`DELETE FROM factory_builder_choices`;
      assert.sameDeepMembers((yield* offered(owner))!, [
        ["wi-start", "start"],
        ["wi-queued", null],
      ]);
      assert.sameDeepMembers((yield* offered(sessions.pm!.session))!, [
        ["wi-start", null],
        ["wi-queued", null],
      ]);
      // A dispatched item whose run has not failed has nothing to start again.
      assert.strictEqual(refusal(yield* restart("wi-queued")), "invalid_input");

      for (const role of ["pm", "developer", "operator"] as const)
        assert.strictEqual(
          refusal(yield* restart("wi-start", sessions[role]!.session)),
          "not_permitted",
        );
      assert.strictEqual(refusal(yield* restart("wi-start", MCP_SESSION)), "not_permitted");
      assert.deepInclude(yield* outbox(), { status: "failed", attempts: 5 });
      assert.lengthOf(yield* auditRows(), 0);

      // Two owners racing: exactly one puts it back in the queue.
      const raced = yield* Effect.all([restart("wi-start"), restart("wi-start")], {
        concurrency: "unbounded",
      });
      assert.sameMembers(raced.map(refusal), ["succeeded", "invalid_input"]);
      const won = raced.find((result) => result._tag === "Success");
      assert.deepStrictEqual(won?._tag === "Success" ? won.success : null, {
        workItemId: WorkItemId.make("wi-start"),
        restarted: "start",
      });
      // A fresh start in every gating column, so budget, freeze and drain apply as they would.
      assert.deepStrictEqual(yield* outbox(), {
        status: "pending",
        attempts: 0,
        idempotency_key: "key-wi-start",
        dispatched_run_id: null,
        claimed_at_ms: null,
        last_error: null,
      });
      const nowMs = yield* Clock.currentTimeMillis;
      assert.deepStrictEqual(yield* auditRows(), [
        {
          actor_id: "owner-actor",
          category: "command",
          entity_id: "wi-start",
          project_id: PROJECT_ALPHA,
          summary: "Started work item wi-start again. It had failed to start after 5 attempts.",
          created_at_ms: nowMs,
        },
      ]);

      // Freeze holds the restarted item like any new start.
      const setMode = (mode: string) =>
        sql`INSERT INTO factory_steering_control_changes(mode,previous_mode,set_by,role,set_at,reason)
          VALUES (${mode},'open','op','operator','2026-12-12T00:00:00Z','test')`;
      yield* setMode("freeze");
      started.length = 0;
      yield* worker.drainOnce();
      assert.deepStrictEqual(started, []);
      yield* setMode("open");
      starterFails = false;
      yield* worker.drainOnce();
      assert.deepStrictEqual(started, ["key-wi-start"]);
      assert.deepInclude(yield* outbox(), { status: "dispatched", dispatched_run_id: "run-1" });

      // Run failed: the builder ended without a commit. Its run, spend and history stay as they were.
      yield* sql`INSERT INTO factory_workflow_starter_runs(run_id,workflow_name,version,idempotency_key,
        project_id,parent_run_id,status,output_json,error_message,started_at_ms,ended_at_ms)
        VALUES ('run-1','factory.intake.triage',1,'key-wi-start',${PROJECT_ALPHA},NULL,'failed',NULL,
          'Candidate finalization failed after step build (no_commit_advance)',1,2)`;
      yield* sql`INSERT INTO factory_execution_correlations(correlation_id,project_id,request_id,outer_run_id,
        interpreted_run_id,status,created_at_ms,updated_at_ms)
        VALUES ('corr-1',${PROJECT_ALPHA},'req-start','run-1','interp-1','failed',1,1)`;
      yield* sql`INSERT INTO factory_org_budget_events(budget_id,scope_kind,project_id,request_id,event_kind,
        cost_usd_delta,recorded_at_ms) VALUES ('budget-1','request',${PROJECT_ALPHA},'req-start','usage_recorded',0.5,1)`;
      // A run that opened a pull request carries review state a new run must not inherit.
      assert.sameDeepMembers((yield* offered(owner))!, [
        ["wi-start", "run"],
        ["wi-queued", null],
      ]);
      // Owners read why the run failed; nobody else does.
      const runErrors = (session: C2RpcSession) =>
        rpc
          .listWorkItems({ projectId: PROJECT_ALPHA, includeOperations: true }, session)
          .pipe(
            Effect.map((board) =>
              board.operations?.map((op) => [op.workItemId, op.runError ?? null]),
            ),
          );
      assert.sameDeepMembers((yield* runErrors(owner))!, [
        ["wi-start", "Candidate finalization failed after step build (no_commit_advance)"],
        ["wi-queued", null],
      ]);
      assert.sameDeepMembers((yield* runErrors(sessions.pm!.session))!, [
        ["wi-start", null],
        ["wi-queued", null],
      ]);
      yield* sql`UPDATE factory_execution_correlations SET pr_number=7`;
      assert.sameDeepMembers((yield* offered(owner))!, [
        ["wi-start", "pull_request"],
        ["wi-queued", null],
      ]);
      const withPr = yield* restart("wi-start");
      assert.strictEqual(
        withPr._tag === "Failure" ? withPr.failure.message : null,
        "This request already has a pull request; continue from the build review.",
      );
      yield* sql`UPDATE factory_execution_correlations SET pr_number=NULL`;
      const history = () =>
        Effect.all({
          starter: sql`SELECT run_id, status, idempotency_key FROM factory_workflow_starter_runs`,
          correlation: sql`SELECT outer_run_id, interpreted_run_id, status FROM factory_execution_correlations`,
          spend: sql`SELECT SUM(cost_usd_delta) AS usd, COUNT(*) AS n FROM factory_org_budget_events`,
        });
      const before = yield* history();

      assert.strictEqual(
        refusal(yield* restart("wi-start", sessions.pm!.session)),
        "not_permitted",
      );
      yield* runFactoryFeatureMigrations();
      yield* sql`INSERT INTO factory_feature_runs(feature_id,project_id,request_id,plan_json,active_run_id,base_sha,selected,progress_json)
        VALUES ('feature',${PROJECT_ALPHA},'req-start','[]','run-1','base',1,'[]')`;
      const action = offered(owner).pipe(
        Effect.map((rows) => rows?.find(([id]) => id === "wi-start")?.[1]),
      );
      assert.isNull(yield* action);
      assert.strictEqual(refusal(yield* restart("wi-start")), "invalid_input");
      yield* sql`UPDATE factory_feature_runs SET retired=1`;
      yield* sql`UPDATE factory_intake_outbox SET status='failed' WHERE work_item_id='wi-start'`;
      for (const status of ["pending", "running"]) {
        yield* sql`UPDATE factory_workflow_starter_runs SET status=${status}`;
        assert.isNull(yield* action);
        assert.strictEqual(refusal(yield* restart("wi-start")), "invalid_input");
      }
      yield* sql`UPDATE factory_workflow_starter_runs SET status='failed'`;
      assert.strictEqual(yield* action, "start");
      yield* sql`UPDATE factory_intake_outbox SET status='dispatched' WHERE work_item_id='wi-start'`;
      assert.strictEqual(yield* action, "run");
      yield* sql`UPDATE factory_intake_outbox SET payload_json='{"repositoryDigest":"system:restore"}' WHERE work_item_id='wi-start'`;
      const held = yield* restart("wi-start");
      assert.equal(
        held._tag === "Failure" ? held.failure.message : null,
        "Confirm the repository and turn on builds in Project setup first.",
      );
      assert.equal((yield* outbox())?.status, "dispatched");
      yield* sql`CREATE TABLE projection_projects(project_id TEXT,workspace_root TEXT,deleted_at TEXT)`;
      yield* sql`INSERT INTO projection_projects VALUES(${PROJECT_ALPHA},'/new-shop',NULL)`;
      yield* sql`CREATE TABLE factory_plugin_project_bindings(project_id TEXT,plugin_name TEXT,enabled INTEGER,requires_review INTEGER,config_json TEXT)`;
      yield* sql`INSERT INTO factory_plugin_project_bindings VALUES(${PROJECT_ALPHA},'factory.workspace.repository',1,0,'{"repoPath":"/new-shop","repo":"","baseBranch":"main","worktreeRoot":"/new-builds"}')`;
      yield* sql`INSERT OR REPLACE INTO factory_builds_switches VALUES('server',1,'owner',1),(${"project:" + PROJECT_ALPHA},1,'owner',1)`;
      const again = yield* restart("wi-start");
      const [pin] =
        yield* sql`SELECT json_extract(payload_json,'$.repositoryDigest') AS digest FROM factory_intake_outbox WHERE work_item_id='wi-start'`;
      assert.match(String(pin?.digest), /^[a-f0-9]{64}$/);
      assert.deepStrictEqual(again._tag === "Success" ? again.success : again, {
        workItemId: WorkItemId.make("wi-start"),
        restarted: "run",
      });
      assert.strictEqual(refusal(yield* restart("wi-start")), "invalid_input");
      // A new key: the starter cannot hand back the failed run, so this is a new run of the same request.
      assert.deepStrictEqual(yield* outbox(), {
        status: "pending",
        attempts: 0,
        idempotency_key: "key-wi-start#restart-1",
        dispatched_run_id: null,
        claimed_at_ms: null,
        last_error: null,
      });
      const [item] = yield* sql<{
        idempotency_key: string;
        workflow_run_id: string | null;
        request_id: string;
      }>`
        SELECT idempotency_key, workflow_run_id, request_id FROM factory_work_items WHERE work_item_id='wi-start'`;
      assert.deepStrictEqual(item, {
        idempotency_key: "key-wi-start#restart-1",
        workflow_run_id: null,
        request_id: "req-start",
      });
      assert.deepStrictEqual(yield* history(), before);
      assert.strictEqual(
        (yield* auditRows())[1]?.summary,
        "Started work item wi-start again. Its run run-1 had failed.",
      );
      const board = yield* rpc.listWorkItems(
        { projectId: PROJECT_ALPHA, includeOperations: true },
        owner,
      );
      assert.strictEqual(
        board.operations?.find((op) => op.workItemId === "wi-start")?.intake,
        "pending",
      );

      // Drain admits only work that has already started; this restart has not.
      yield* setMode("drain");
      started.length = 0;
      yield* worker.drainOnce();
      assert.deepStrictEqual(started, []);
      yield* setMode("open");
      yield* worker.drainOnce();
      assert.deepStrictEqual(started, ["key-wi-start#restart-1"]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          sqlite,
          rolesLayer,
          storeLayer,
          manualLayer,
          pollerLayer,
          rpcLayer,
          workerLayer,
          auditLayer,
        ),
      ),
    );
  });

  it.effect("lists a request's latest failed build for people who can start it again", () => {
    const { sqlite, roles, rolesLayer, storeLayer, manualLayer, pollerLayer, rpcLayer } =
      restartLayers();
    const day = 24 * 60 * 60_000;
    const now = 1_765_540_800_000;
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runIntakeMigrations();
      yield* runWorkflowCompositionMigrations();
      yield* runInterpreterMigrations();
      yield* runFactoryExecutionMigrations();
      yield* runFactorySteeringMigrations();
      yield* runOrgPolicyMigrations();
      yield* runFactoryFeatureMigrations();
      yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, payload_json TEXT, deleted_at TEXT, archived_at TEXT)`;
      const session = (role: "owner" | "operator") => {
        const actorId = SteeringAuthorId.make(`${role}-actor`);
        const value = { ...PM_ALICE_SESSION, subject: `user:${role}` };
        roles.registerPrincipal({ subject: value.subject, actorId, displayName: role });
        return Effect.as(roles.service.setRole({ projectId: PROJECT_ALPHA, actorId, role }), {
          actorId,
          session: value,
        });
      };
      const owner = yield* session("owner");
      const operator = yield* session("operator");
      const build = (id: string, endedAtMs = now - day, projectId = PROJECT_ALPHA) =>
        Effect.all([
          sql`INSERT INTO factory_work_items(work_item_id,project_id,source,incident_key,occurrence_key,trigger_kind,
            idempotency_key,redacted_summary,payload_digest_sha256,redacted_field_count,severity,first_seen_at_ms,
            last_seen_at_ms,occurrence_count,request_id,created_at_ms,updated_at_ms)
            VALUES (${id},${projectId},'manual',${id},'first','manual',${`key-${id}`},'summary',
              ${"a".repeat(64)},0,'high',1,1,1,${`req-${id}`},1,1)`,
          sql`INSERT INTO factory_intake_outbox(outbox_id,work_item_id,project_id,idempotency_key,workflow_name,
            workflow_version,payload_json,status,attempts,dispatched_run_id,created_at_ms,updated_at_ms)
            VALUES (${`out-${id}`},${id},${projectId},${`key-${id}`},'build',1,'{}','dispatched',1,${`run-${id}`},1,1)`,
          sql`INSERT INTO factory_workflow_starter_runs(run_id,workflow_name,version,idempotency_key,project_id,
            status,error_message,started_at_ms,ended_at_ms)
            VALUES (${`run-${id}`},'build',1,${`key-${id}`},${projectId},'failed','Stopped.',1,${endedAtMs})`,
          sql`INSERT INTO factory_execution_correlations(correlation_id,project_id,request_id,outer_run_id,
            interpreted_run_id,status,created_at_ms,updated_at_ms)
            VALUES (${`corr-${id}`},${projectId},${`req-${id}`},${`run-${id}`},${`inner-${id}`},'failed',1,1)`,
          sql`INSERT INTO orchestration_v2_projection_threads VALUES (${`req-${id}`},${projectId},'{}',NULL,NULL)`,
        ]);
      for (const id of [
        "failed",
        "settled",
        "archived",
        "deleted",
        "opened-pr",
        "again",
        "rejected",
      ])
        yield* build(id);
      yield* build("old", now - 15 * day);
      yield* build("other-project", now - day, PROJECT_BETA);
      yield* sql`INSERT INTO factory_intake_settlements(outbox_id,revision,action,actor_id,at_ms)
        VALUES ('out-settled',1,'settle','owner-actor',1)`;
      yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at='2026-12-01' WHERE thread_id='req-archived'`;
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at='2026-12-01' WHERE thread_id='req-deleted'`;
      yield* sql`UPDATE factory_execution_correlations SET pr_number=7 WHERE correlation_id='corr-opened-pr'`;
      // Someone already started this one again: its earlier failure is history.
      yield* sql`UPDATE factory_work_items SET idempotency_key='key-again#restart-1' WHERE work_item_id='again'`;
      yield* sql`UPDATE factory_intake_outbox SET idempotency_key='key-again#restart-1',dispatched_run_id='run-again-2'
        WHERE work_item_id='again'`;
      yield* sql`INSERT INTO factory_workflow_starter_runs(run_id,workflow_name,version,idempotency_key,project_id,
        status,started_at_ms,ended_at_ms)
        VALUES ('run-again-2','build',1,'key-again#restart-1',${PROJECT_ALPHA},'completed',2,3)`;
      yield* TestClock.setTime(now);
      const rpc = yield* IntakeRpc;
      const listed = (viewer: typeof owner) =>
        rpc
          .listWorkItems({ includeOperations: true, inboxActorId: viewer.actorId }, viewer.session)
          .pipe(Effect.map(({ operations }) => operations ?? []));
      const shown = (yield* listed(owner)).find((op) => op.workItemId === "failed");
      assert.strictEqual(shown?.restartable, "run");
      assert.isNotNull(shown?.needsYou);
      assert.sameMembers(
        (yield* listed(owner)).map((op) => op.workItemId as string),
        ["failed", "rejected"],
      );
      yield* sql`INSERT INTO factory_interpreter_runs(run_id,project_id,workflow_id,version,canonical_sha256,
        template_pins_json,node_ids_json,definition_snapshot_json,input_json,idempotency_key,status,
        current_node_id,completed_node_ids_json,execution_context_json,pinned_at_ms,started_at_ms,updated_at_ms)
        VALUES ('inner-rejected',${PROJECT_ALPHA},'build',1,${"a".repeat(64)},'[]','["review"]','{}','{}','k',
          'failed','review','[]','{}',1,1,1)`;
      yield* sql`INSERT INTO factory_steering_decisions(decision_id,request_id,card_json,state,action,decide_json,opened_at,decided_at)
        VALUES ('gate:inner-rejected:review:release','req-rejected','{}','closed','reject','{"rationale":"Not now."}','2026-12-11','2026-12-11')`;
      assert.deepStrictEqual(
        (yield* listed(owner)).map((op) => op.workItemId as string),
        ["failed"],
      );
      assert.deepStrictEqual(yield* listed(operator), []);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(sqlite, rolesLayer, storeLayer, manualLayer, pollerLayer, rpcLayer),
      ),
    );
  });

  // M5-1: the operator finds the oldest blocked request across projects, with one owner and SLA.
  it.effect(
    "puts the oldest blocked request first across projects, with one owner and its SLA",
    () => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const pluginHostLayer = Layer.succeed(
        PluginHostPort,
        PluginHostPort.of(makeFakePluginHost()),
      );
      const roles = makeFakeProjectRoleStore();
      const rolesLayer = Layer.succeed(ProjectRolePort, ProjectRolePort.of(roles.service));
      const storeLayer = IntakeStore.layer.pipe(Layer.provide(sqlite));
      const registryLayer = IntakePluginRegistry.layerWith({
        initialAdapters: [ManualPmPushPlugin.manualPmPushPlugin],
      }).pipe(Layer.provide(pluginHostLayer));
      const manualLayer = ManualPmPushPlugin.layer.pipe(
        Layer.provide(Layer.mergeAll(storeLayer, PayloadRedactor.layer)),
      );
      const pollerLayer = IntakePollerScheduler.layer.pipe(
        Layer.provide(
          Layer.mergeAll(storeLayer, registryLayer, PayloadRedactor.layer, pluginHostLayer),
        ),
      );
      const rpcLayer = layer.pipe(
        Layer.provide(Layer.mergeAll(storeLayer, manualLayer, pollerLayer, rolesLayer, sqlite)),
      );
      const t0 = 1_765_540_800_000;
      const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runIntakeMigrations();
        yield* runWorkflowCompositionMigrations();
        yield* runInterpreterMigrations();
        yield* runFactoryExecutionMigrations();
        yield* runFactorySteeringMigrations();
        yield* runOrgPolicyMigrations();
        yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, payload_json TEXT, deleted_at TEXT)`;
        const operator = SteeringAuthorId.make("op-root");
        roles.registerPrincipal({
          subject: OPERATOR_SESSION.subject,
          actorId: operator,
          displayName: "Op",
        });
        for (const projectId of [PROJECT_ALPHA, PROJECT_BETA])
          yield* roles.service.setRole({ projectId, actorId: operator, role: "operator" });
        yield* roles.service.setRole({
          projectId: PROJECT_ALPHA,
          actorId: SteeringAuthorId.make("olga"),
          role: "owner",
        });
        yield* roles.service.setRole({
          projectId: PROJECT_BETA,
          actorId: SteeringAuthorId.make("ben"),
          role: "owner",
        });
        const item = (id: string, projectId: ProjectId, createdAtMs: number) =>
          sql`INSERT INTO factory_work_items(work_item_id,project_id,source,incident_key,occurrence_key,
        trigger_kind,idempotency_key,redacted_summary,payload_digest_sha256,redacted_field_count,severity,
        first_seen_at_ms,last_seen_at_ms,occurrence_count,workflow_run_id,request_id,created_at_ms,updated_at_ms)
        VALUES (${id},${projectId},'manual',${id},'first','manual',${`key-${id}`},'summary',
          ${"a".repeat(64)},0,'high',1,1,1,${`outer-${id}`},${`req-${id}`},${createdAtMs},${createdAtMs})`;
        const correlation = (id: string, projectId: ProjectId) =>
          sql`INSERT INTO factory_execution_correlations(correlation_id,project_id,request_id,pm_thread_id,
        outer_run_id,interpreted_run_id,status,created_at_ms,updated_at_ms)
        VALUES (${`corr-${id}`},${projectId},${`req-${id}`},${`req-${id}`},${`outer-${id}`},
          ${`run-${id}`},'running',1,1)`;
        const command = (id: string, requestId: string, author: string, state: string) =>
          sql`INSERT INTO factory_steering_commands(command_id,payload_json,request_id,author,kind,step_id,
        seen_attempt_id,expected_intent_revision,received_at,delivery_state)
        VALUES (${id},'{}',${requestId},${author},'send','step:build','attempt-1',1,${iso(t0)},${state})`;
        for (const [id, projectId, createdAtMs] of [
          ["quiet", PROJECT_ALPHA, 0],
          ["a-first", PROJECT_ALPHA, 1],
          ["b-later", PROJECT_BETA, 2],
        ] as const) {
          yield* item(id, projectId, createdAtMs);
          yield* correlation(id, projectId);
        }
        // Alpha's request was submitted first but has waited only 7 minutes on its author.
        yield* command("c-a", "req-a-first", "amy", "received");
        yield* sql`INSERT INTO factory_steering_holds(hold_id,command_id,request_id,step_id,state,classification,created_at)
        VALUES ('c-a','c-a','req-a-first','step:build','held','ambiguous',${iso(t0 + 5 * 60_000)})`;
        // Beta's blocked command has waited 12 minutes, so it is the oldest blocked request.
        yield* command("c-b", "req-b-later", "bob", "blocked");
        yield* sql`INSERT INTO factory_steering_blocked_escalations(command_id,blocked_reason,escalated_by,recipient,escalated_at)
        VALUES ('c-b','tool_unavailable','system','ben',${iso(t0)})`;
        yield* TestClock.setTime(t0 + 12 * 60_000);

        const rpc = yield* IntakeRpc;
        const inbox = yield* rpc.listWorkItems(
          { includeOperations: true, inboxActorId: operator },
          OPERATOR_SESSION,
        );
        assert.deepStrictEqual(
          inbox.workItems.map((workItem) => workItem.workItemId),
          ["b-later", "a-first", "quiet"],
        );
        const byId = new Map(inbox.operations?.map((op) => [op.workItemId, op]));
        assert.deepStrictEqual(byId.get(WorkItemId.make("b-later"))?.needsYou, {
          kind: "blocked",
          sinceMs: t0,
          also: [],
          owner: "ben",
          role: "project_owner",
          sla: {
            state: "due_soon",
            ageMs: 12 * 60_000,
            dueAtMs: t0 + 30 * 60_000,
            changesAtMs: t0 + 30 * 60_000,
          },
        });
        assert.strictEqual(byId.get(WorkItemId.make("a-first"))?.needsYou?.owner, "amy");
        assert.strictEqual(byId.get(WorkItemId.make("a-first"))?.needsYou?.sla.state, "on_track");
        assert.isNull(byId.get(WorkItemId.make("quiet"))?.needsYou);
        // A full page cannot push a waiting request out: waiting work is read first.
        const page = yield* rpc.listWorkItems(
          { includeOperations: true, inboxActorId: operator, limit: 2 },
          OPERATOR_SESSION,
        );
        assert.deepStrictEqual(
          page.workItems.map((workItem) => workItem.workItemId),
          ["b-later", "a-first"],
        );
        // Source intake has no request id: its run is keyed by the starter run, as the board keys it.
        yield* sql`INSERT INTO factory_work_items(work_item_id,project_id,source,incident_key,occurrence_key,
          trigger_kind,idempotency_key,redacted_summary,payload_digest_sha256,redacted_field_count,severity,
          first_seen_at_ms,last_seen_at_ms,occurrence_count,workflow_run_id,request_id,created_at_ms,updated_at_ms)
          VALUES ('src-held',${PROJECT_ALPHA},'sentry','src-held','first','first_seen','key-src-held','summary',
            ${"a".repeat(64)},0,'high',1,1,1,NULL,NULL,3,3)`;
        yield* sql`INSERT INTO factory_workflow_starter_runs(run_id,workflow_name,version,idempotency_key,
          project_id,status,error_message,started_at_ms)
          VALUES ('outer-src-held','build',1,'key-src-held',${PROJECT_ALPHA},'pending','[budget_cap_reached]',1)`;
        yield* sql`INSERT INTO factory_execution_correlations(correlation_id,project_id,request_id,pm_thread_id,
          outer_run_id,interpreted_run_id,status,created_at_ms,updated_at_ms)
          VALUES ('corr-src-held',${PROJECT_ALPHA},'outer-src-held','outer-src-held','outer-src-held',
            'run-src-held','running',1,1)`;
        const fronted = yield* rpc.listWorkItems(
          { includeOperations: true, inboxActorId: operator, limit: 3 },
          OPERATOR_SESSION,
        );
        assert.deepStrictEqual(
          fronted.workItems.map((workItem) => workItem.workItemId).toSorted(),
          ["a-first", "b-later", "src-held"],
        );
        // The project board carries the same rows, so its Needs attention count matches the inbox.
        const board = yield* rpc.listWorkItems(
          { projectId: PROJECT_ALPHA, includeOperations: true },
          OPERATOR_SESSION,
        );
        assert.deepStrictEqual(
          new Map(board.operations?.map((op) => [op.workItemId, op.needsYou])),
          new Map(
            ["a-first", "quiet", "src-held"].map((id) => [
              WorkItemId.make(id),
              (
                byId.get(WorkItemId.make(id)) ??
                fronted.operations?.find((op) => op.workItemId === id)
              )?.needsYou,
            ]),
          ),
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(sqlite, rolesLayer, storeLayer, manualLayer, pollerLayer, rpcLayer),
        ),
      );
    },
  );

  it.effect("lets only an owner choose bug, not a bug or automatic, and audits each choice", () => {
    const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
    const pluginHostLayer = Layer.succeed(PluginHostPort, PluginHostPort.of(makeFakePluginHost()));
    const roles = makeFakeProjectRoleStore();
    const rolesLayer = Layer.succeed(ProjectRolePort, ProjectRolePort.of(roles.service));
    const storeLayer = IntakeStore.layer.pipe(Layer.provide(sqlite));
    const auditLayer = AuditLogStore.layer.pipe(Layer.provide(sqlite));
    const registryLayer = IntakePluginRegistry.layerWith({
      initialAdapters: [ManualPmPushPlugin.manualPmPushPlugin],
    }).pipe(Layer.provide(pluginHostLayer));
    const manualLayer = ManualPmPushPlugin.layer.pipe(
      Layer.provide(Layer.mergeAll(storeLayer, PayloadRedactor.layer)),
    );
    const pollerLayer = IntakePollerScheduler.layer.pipe(
      Layer.provide(
        Layer.mergeAll(storeLayer, registryLayer, PayloadRedactor.layer, pluginHostLayer),
      ),
    );
    const rpcLayer = layer.pipe(
      Layer.provide(
        Layer.mergeAll(storeLayer, manualLayer, pollerLayer, rolesLayer, sqlite, auditLayer),
      ),
    );
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runIntakeMigrations();
      yield* runWorkflowCompositionMigrations();
      yield* runInterpreterMigrations();
      yield* runFactoryExecutionMigrations();
      yield* runFactorySteeringMigrations();
      yield* runOrgPolicyMigrations();
      yield* runComplianceMigrations();
      yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, payload_json TEXT, deleted_at TEXT)`;
      const sessions = Object.fromEntries(
        (["owner", "pm"] as const).map((role) => {
          const actorId = SteeringAuthorId.make(`${role}-actor`);
          const session = { ...PM_ALICE_SESSION, subject: `user:${role}` };
          roles.registerPrincipal({ subject: session.subject, actorId, displayName: role });
          return [role, { session, actorId, role }];
        }),
      );
      for (const { actorId, role } of Object.values(sessions))
        yield* roles.service.setRole({ projectId: PROJECT_ALPHA, actorId, role });
      const owner = sessions.owner!.session;
      const pm = sessions.pm!.session;
      yield* sql`INSERT INTO factory_work_items(work_item_id,project_id,source,incident_key,occurrence_key,
        trigger_kind,idempotency_key,redacted_summary,payload_digest_sha256,redacted_field_count,severity,
        first_seen_at_ms,last_seen_at_ms,occurrence_count,workflow_run_id,request_id,created_at_ms,updated_at_ms)
        VALUES ('wi-kind',${PROJECT_ALPHA},'manual','wi-kind','first','manual','key-kind','summary',
          ${"a".repeat(64)},0,'high',1,1,1,NULL,'req-kind',1,1)`;
      yield* sql`INSERT INTO factory_intake_outbox(outbox_id,work_item_id,project_id,idempotency_key,workflow_name,
        workflow_version,payload_json,status,attempts,claimed_at_ms,dispatched_run_id,created_at_ms,updated_at_ms)
        VALUES ('outbox-kind','wi-kind',${PROJECT_ALPHA},'key-kind','factory.intake.triage',1,'{}',
          'pending',0,NULL,NULL,1,1)`;
      const rpc = yield* IntakeRpc;
      const setKind = (
        kind: "bug" | "not_bug" | null,
        session: C2RpcSession = owner,
        id = "wi-kind",
      ) =>
        rpc
          .setWorkItemKind(
            { projectId: PROJECT_ALPHA, workItemId: WorkItemId.make(id), kind },
            session,
          )
          .pipe(Effect.result);
      const refusal = (result: { _tag: string; failure?: unknown }) =>
        result._tag === "Failure" ? (result.failure as { reason: string }).reason : "succeeded";
      const board = (session: C2RpcSession) =>
        rpc.listWorkItems({ projectId: PROJECT_ALPHA, includeOperations: true }, session).pipe(
          Effect.map((result) => ({
            kind: result.workItems[0]?.kind ?? null,
            editable: result.operations?.[0]?.kindEditable ?? null,
            bugTicket: result.operations?.[0]?.bugTicket,
          })),
        );
      const audits = () =>
        sql<{ actor_id: string; entity_id: string; summary: string }>`
          SELECT actor_id, entity_id, summary FROM factory_audit_log ORDER BY seq`;

      assert.deepStrictEqual(yield* board(owner), { kind: null, editable: true, bugTicket: null });
      assert.deepStrictEqual(yield* board(pm), { kind: null, editable: null, bugTicket: null });
      for (const kind of ["bug", "not_bug", null] as const)
        assert.strictEqual(refusal(yield* setKind(kind, pm)), "not_permitted");
      assert.strictEqual(refusal(yield* setKind("bug", MCP_SESSION)), "not_permitted");
      assert.strictEqual(refusal(yield* setKind("bug", owner, "wi-missing")), "not_found");
      assert.lengthOf(yield* audits(), 0);

      assert.strictEqual(refusal(yield* setKind("bug")), "succeeded");
      // Marking it again changes nothing and is not audited twice.
      assert.strictEqual(refusal(yield* setKind("bug")), "succeeded");
      assert.deepStrictEqual(yield* board(pm), {
        kind: "bug",
        editable: null,
        bugTicket: "marked",
      });
      const [stored] = yield* sql<{ ticket_kind: string | null }>`
        SELECT ticket_kind FROM factory_work_items WHERE work_item_id='wi-kind'`;
      assert.strictEqual(stored?.ticket_kind, "bug");

      assert.strictEqual(refusal(yield* setKind("not_bug")), "succeeded");
      assert.deepStrictEqual(yield* board(pm), {
        kind: "not_bug",
        editable: null,
        bugTicket: "not_bug",
      });
      assert.strictEqual(refusal(yield* setKind(null)), "succeeded");
      assert.deepStrictEqual(yield* board(owner), { kind: null, editable: true, bugTicket: null });
      assert.deepStrictEqual(yield* audits(), [
        {
          actor_id: "owner-actor",
          entity_id: "wi-kind",
          summary: "Marked work item wi-kind as a bug.",
        },
        {
          actor_id: "owner-actor",
          entity_id: "wi-kind",
          summary: "Marked work item wi-kind as not a bug.",
        },
        {
          actor_id: "owner-actor",
          entity_id: "wi-kind",
          summary: "Left work item wi-kind to the automatic bug rules.",
        },
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(sqlite, rolesLayer, storeLayer, manualLayer, pollerLayer, rpcLayer),
      ),
    );
  });
});
