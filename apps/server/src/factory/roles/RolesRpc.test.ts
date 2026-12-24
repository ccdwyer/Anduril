import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  type AuthClientSession,
  type AuthPairingLink,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { createIntakeWorkflow, FactoryAuthoringError } from "@t3tools/contracts/factoryAuthoring";
import {
  FactoryRolesListProjectMembersResult,
  FactoryRolesRevokeProjectRoleInput,
  FactoryRolesSetProjectRoleInput,
} from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { EnvironmentAuth, MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import { makeBoardPhoneCheck, PhoneCheck, phoneInput } from "../intake/manual/PhoneCheck.ts";
import { ServerConfig } from "../../config.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import {
  makeWorkflowExecutionBridgeLayer,
  WorkflowExecutionBridge,
} from "../workflows/WorkflowStarterPort.ts";
import { makeFakeWorkflowDefinitionStore } from "../authoring/fakes/FakeAuthoringPorts.ts";
import { OrgRolePolicyPort, OrgRolePolicyPortError } from "../org/policies/OrgRolePolicyPort.ts";
import { runFleetMigrations } from "../fleet/registry/FleetMigrations.ts";
import * as WorkerRegistry from "../fleet/registry/WorkerRegistry.ts";
import { runSchedulerMigrations } from "../fleet/scheduler/SchedulerMigrations.ts";
import { projectFolder } from "../intake/core/RepositorySetup.testSupport.ts";
import { repositoryReady } from "../intake/core/RepositorySetup.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
import { runFactoryPluginMigrations } from "../plugins/host/PluginMigrations.ts";
import { canExecuteChatRequest } from "../intake/ChatExecutionAccess.ts";
import { runOrgPolicyMigrations } from "../org/policies/OrgPolicyMigrations.ts";
import * as OrgRolePolicyEngine from "../org/policies/OrgRolePolicyEngine.ts";
import * as ProjectAccessGuard from "./ProjectAccessGuard.ts";
import * as ProjectRoleStore from "./ProjectRoleStore.ts";
import { runRolesMigrations } from "./RolesMigrations.ts";
import * as RolesRpc from "./RolesRpc.ts";

const decodeRemoval = Schema.decodeUnknownSync(FactoryRolesRevokeProjectRoleInput);
const encodeMembers = Schema.encodeEffect(FactoryRolesListProjectMembersResult);
const decodeMembers = Schema.decodeUnknownEffect(FactoryRolesListProjectMembersResult);
const decodeGrant = Schema.decodeUnknownSync(FactoryRolesSetProjectRoleInput);

const makeTestLayer = (
  catalog?: () => readonly ServerProvider[],
  initialOwner?: ProjectRoleStore.BootstrapInitialOwnerInput,
  awaiting?: () => readonly ProviderInstanceId[],
  auth: Layer.Layer<EnvironmentAuth> = Layer.mock(EnvironmentAuth, {}),
) => {
  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  const sqlite = initialOwner
    ? Layer.effectDiscard(runRolesMigrations()).pipe(Layer.provideMerge(database))
    : database;
  const roles = (
    initialOwner ? ProjectRoleStore.layerWith({ initialOwner }) : ProjectRoleStore.layer
  ).pipe(Layer.provide(sqlite));
  const guard = ProjectAccessGuard.layer.pipe(Layer.provide(roles));
  const bridge = makeWorkflowExecutionBridgeLayer();
  const workers = WorkerRegistry.layer.pipe(Layer.provide(sqlite));
  const registry = catalog
    ? Layer.mock(ProviderRegistry, {
        getProviders: Effect.sync(catalog),
        awaitingFirstCheck: Effect.sync(awaiting ?? (() => [])),
      })
    : Layer.empty;
  const rpc = RolesRpc.layer.pipe(
    Layer.provide(Layer.mergeAll(roles, guard, bridge, sqlite, registry, workers, auth)),
  );
  return Layer.mergeAll(sqlite, roles, guard, bridge, rpc);
};

it.effect("only shows phone restart commands to sessions that can maintain the server", () => {
  const actorId = SteeringAuthorId.make("operator");
  const subject = "first-person";
  const commands = { android: "anduril up --android-checks --base-dir /private/home" };
  const config = Layer.effect(
    ServerConfig,
    Effect.gen(function* () {
      return { ...(yield* ServerConfig), phoneChecksCommands: commands };
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-roles-phone-" })));
  return Effect.gen(function* () {
    const rpc = yield* RolesRpc.RolesRpc;
    const input = { projectId: ProjectId.make("alpha"), readinessFor: actorId };
    const session = { subject, scopes: [AuthOrchestrationOperateScope] };
    const limited = yield* rpc.listProjectMembers(input, session);
    assert.isDefined(limited.readiness);
    assert.notProperty(limited.readiness, "phoneChecksCommands");
    assert.notInclude(JSON.stringify(limited), "/private/home");
    const admin = yield* rpc.listProjectMembers(input, {
      subject,
      scopes: [...session.scopes, AuthEnvironmentMaintainScope],
    });
    assert.deepStrictEqual(admin.readiness?.phoneChecksCommands, commands);
  }).pipe(
    Effect.provide(makeTestLayer(undefined, { subject, actorId }).pipe(Layer.provideMerge(config))),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
    Effect.provide(NodeServices.layer),
  );
});

it.effect("directs a paired first operator to SSO before requesting an invitation", () =>
  Effect.gen(function* () {
    const rpc = yield* RolesRpc.RolesRpc;
    const missing = yield* Effect.flip(
      rpc.whoami({}, { subject: "one-time-token", scopes: [AuthOrchestrationOperateScope] }),
    );
    assert.isTrue(missing.signInRequired);
  }).pipe(
    Effect.provide(makeTestLayer(undefined, { subject: "test-owner" })),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({
        T3CODE_FACTORY_OIDC: JSON.stringify({
          issuer: "https://fixture.invalid",
          authorizationEndpoint: "https://fixture.invalid/authorize",
          tokenEndpoint: "https://fixture.invalid/token",
          clientId: "test",
          redirectUri: "https://fixture.invalid/callback",
          members: [{ subject: "test-owner", actorId: "test-owner" }],
          jwks: { keys: [{ kty: "EC", kid: "test", crv: "P-256", x: "x", y: "y" }] },
        }),
      }),
    ),
  ),
);

it.effect(
  "offers the configured first operator a single project claim until any owner accepts",
  () => {
    const actorId = SteeringAuthorId.make("operator");
    const initialOwner = { subject: "first-person", actorId };
    return Effect.gen(function* () {
      const store = yield* ProjectRoleStore.ProjectRoleStore;
      const rpc = yield* RolesRpc.RolesRpc;
      const projectId = ProjectId.make("alpha");
      const other = SteeringAuthorId.make("other");
      const session = { subject: initialOwner.subject, scopes: [AuthOrchestrationOperateScope] };
      const second = { subject: "second-person", scopes: session.scopes };
      yield* store.registerPrincipal({
        subject: second.subject,
        displayName: "Other",
        actorId: other,
        globalOperator: true,
      });
      const read = rpc.listProjectMembers({ projectId, readinessFor: actorId }, session);
      const offer = yield* read;
      assert.isTrue(offer.canBecomeOwner);
      assert.isEmpty(offer.members);
      assert.notInclude(JSON.stringify(offer), initialOwner.subject);
      assert.notOk(
        (yield* rpc.listProjectMembers({ projectId, readinessFor: other }, second)).canBecomeOwner,
      );
      assert.notOk(
        (yield* rpc.listProjectMembers(
          { projectId, readinessFor: actorId },
          { ...session, scopes: [AuthOrchestrationReadScope] },
        )).canBecomeOwner,
      );
      const claim = { projectId, actorId, role: "owner", becomeOwner: true } as const;
      yield* Effect.flip(rpc.setProjectRole({ ...claim, actorId: other }, second));
      yield* Effect.flip(rpc.setProjectRole({ ...claim, actorId: other }, session));
      assert.isEmpty((yield* read).members);
      yield* Effect.flip(
        rpc.setProjectRole(claim, { ...session, scopes: [AuthOrchestrationReadScope] }),
      );
      const saved = yield* rpc.setProjectRole(claim, session);
      assert.deepStrictEqual(saved.member.roles, ["owner"]);
      assert.notOk((yield* read).canBecomeOwner);
      yield* Effect.flip(rpc.setProjectRole(claim, session));
      const beta = ProjectId.make("beta");
      assert.isTrue(
        (yield* rpc.listProjectMembers({ projectId: beta, readinessFor: actorId }, session))
          .canBecomeOwner,
      );
      yield* store.setRole({ projectId: beta, actorId: other, role: "owner" });
      yield* Effect.flip(rpc.setProjectRole({ ...claim, projectId: beta }, session));
      assert.deepStrictEqual(
        (yield* store.listProjectMembers(beta)).map((m) => m.actorId),
        [other],
      );
    }).pipe(Effect.provide(makeTestLayer(undefined, initialOwner)));
  },
);

it.effect("grants submission only to the selected PM with the role in one owner decision", () =>
  Effect.gen(function* () {
    yield* runRolesMigrations();
    yield* runOrgPolicyMigrations();
    const store = yield* ProjectRoleStore.ProjectRoleStore;
    const rpc = yield* RolesRpc.RolesRpc;
    const projectId = ProjectId.make("alpha");
    const other = ProjectId.make("beta");
    const owner = SteeringAuthorId.make("owner");
    const pm = SteeringAuthorId.make("pm");
    const peer = SteeringAuthorId.make("peer");
    const session = (subject: string) => ({ subject, scopes: [AuthOrchestrationOperateScope] });
    for (const actorId of [owner, pm, peer])
      yield* store.registerPrincipal({ actorId, subject: actorId, displayName: actorId });
    yield* store.setRole({ projectId, actorId: owner, role: "owner" });
    yield* store.setRole({ projectId, actorId: peer, role: "pm" });
    yield* store.setRole({ projectId: other, actorId: pm, role: "pm" });
    const queue = (actorId: typeof pm, project = projectId) =>
      rpc
        .listProjectMembers({ projectId: project, readinessFor: actorId }, session(actorId))
        .pipe(Effect.map(({ readiness }) => readiness?.actions?.queueBuild));
    const grant = { projectId, actorId: pm, role: "pm", submitWork: true } as const;
    const checkRequest = (actorId: typeof pm, project = projectId) =>
      rpc.listProjectMembers({ projectId: project, submissionFor: actorId }, session(actorId));
    const checkBoard = (actorId: typeof pm, project = projectId) =>
      rpc.listProjectMembers({ projectId: project, readinessFor: actorId }, session(actorId));
    const early = yield* checkRequest(peer);
    assert.isUndefined(early.readiness);
    assert.deepInclude(early, { mobileVerifiers: { ios: "server", android: "server" } });
    assert.deepStrictEqual(early.submission, { actorId: peer, projectId, access: "role_required" });
    assert.strictEqual((yield* checkBoard(peer)).submitterId, owner);
    assert.isNull((yield* checkBoard(pm, other)).submitterId);
    const staleActor = yield* Effect.flip(
      rpc.listProjectMembers({ projectId, submissionFor: pm }, session(peer)),
    );
    assert.strictEqual(staleActor.reason, "not_permitted");
    assert.strictEqual(yield* queue(peer), "role_required");
    const denied = yield* Effect.flip(rpc.setProjectRole(grant, session(peer)));
    assert.strictEqual(denied.reason, "owner_required");
    const saved = yield* rpc.setProjectRole(grant, session(owner));
    assert.strictEqual(yield* queue(pm), "allowed");
    assert.isTrue(saved.member.submitWork);
    assert.strictEqual((yield* checkRequest(pm)).submission?.access, "allowed");
    assert.strictEqual((yield* checkBoard(owner)).submitterId, pm);
    const readOnly = yield* rpc.listProjectMembers(
      { projectId, submissionFor: pm },
      { subject: pm, scopes: [AuthOrchestrationReadScope] },
    );
    assert.strictEqual(readOnly.submission?.access, "read_only");
    assert.isTrue(
      (yield* store.listProjectMembers(projectId)).find((m) => m.actorId === pm)?.submitWork,
    );
    assert.strictEqual(yield* queue(peer), "role_required");
    assert.strictEqual(yield* queue(pm, other), "role_required");
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, deleted_at TEXT, payload_json TEXT)`;
    yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('thread', ${projectId}, NULL, '{"lineage":{"rootThreadId":"thread"}}')`;
    yield* store.bindRequestProject(FactoryRequestId.make("thread"), projectId);
    const execute = (selected: boolean) =>
      canExecuteChatRequest(sql, store, {
        projectId,
        pmActorId: pm,
        pmThreadId: "thread",
        selected,
      });
    assert.isTrue(yield* execute(false));
    assert.isFalse(yield* execute(true));
    for (const action of ["manage_intake", "manage_fleet", "publish_preview"] as const)
      assert.isFalse(yield* store.canAccessProject({ projectId, actorId: pm, action }));
    yield* rpc.setProjectRole({ ...grant, submitWork: false }, session(owner));
    assert.strictEqual(yield* queue(pm), "role_required");
    assert.isFalse(yield* execute(false));
    yield* rpc.setProjectRole(grant, session(owner));
    yield* rpc.revokeProjectRole({ projectId, actorId: pm, role: "pm" }, session(owner));
    const stale = yield* Effect.flip(
      rpc.setProjectRole({ ...grant, expectedSubmitWork: true, submitWork: false }, session(owner)),
    );
    assert.strictEqual(stale.reason, "invalid_input");
    assert.isFalse(
      (yield* store.listProjectMembers(projectId)).some((member) => member.actorId === pm),
    );
    yield* rpc.setProjectRole({ projectId, actorId: pm, role: "pm" }, session(owner));
    const duplicate = yield* Effect.flip(
      rpc.setProjectRole({ ...grant, expectedSubmitWork: null }, session(owner)),
    );
    assert.strictEqual(duplicate.reason, "invalid_input");
    assert.strictEqual(yield* queue(pm), "role_required");
  }).pipe(Effect.provide(OrgRolePolicyEngine.layer.pipe(Layer.provideMerge(makeTestLayer())))),
);

it.effect("names someone who can start, approve and submit a request from the Board", () =>
  Effect.gen(function* () {
    yield* runRolesMigrations();
    yield* runOrgPolicyMigrations();
    const store = yield* ProjectRoleStore.ProjectRoleStore;
    const policies = yield* OrgRolePolicyEngine.OrgRolePolicyEngine;
    const projectId = ProjectId.make("alpha");
    const owner = SteeringAuthorId.make("owner");
    const pm = SteeringAuthorId.make("pm");
    const developer = SteeringAuthorId.make("alex");
    for (const actorId of [owner, developer, pm])
      yield* store.registerPrincipal({ actorId, subject: actorId, displayName: actorId });
    yield* store.setRole({ projectId, actorId: owner, role: "owner" });
    yield* store.setRole({ projectId, actorId: developer, role: "developer" });
    const submitter = Effect.gen(function* () {
      return yield* store.findSubmitter(projectId, yield* store.listProjectMembers(projectId));
    });
    assert.strictEqual(yield* submitter, owner);
    yield* store.setRole({ projectId, actorId: pm, role: "pm", submitWork: true });
    assert.strictEqual(yield* submitter, pm);
    const rpc = yield* RolesRpc.RolesRpc;
    const session = { subject: pm, scopes: [AuthOrchestrationOperateScope] };
    for (const action of ["approve", "steer"] as const) {
      yield* policies.setProjectPolicy({
        projectId,
        actorId: owner,
        role: "pm",
        allowedActions: ["read_request", action],
      });
      assert.strictEqual(yield* submitter, owner);
      const board = yield* rpc.listProjectMembers({ projectId, readinessFor: pm }, session);
      const chat = yield* rpc.listProjectMembers({ projectId, submissionFor: pm }, session);
      assert.strictEqual(board.readiness?.actions?.queueBuild, "allowed");
      assert.strictEqual(chat.submission?.access, "allowed");
      assert.deepStrictEqual(board.requestAccess, {
        steer: action === "steer" ? "allowed" : "role_required",
        approve: action === "approve" ? "allowed" : "role_required",
      });
      assert.deepStrictEqual(chat.requestAccess, board.requestAccess);
    }
    yield* store.setRole({ projectId, actorId: pm, role: "gate_approver" });
    assert.strictEqual(yield* submitter, pm);
    const restored = yield* rpc.listProjectMembers({ projectId, submissionFor: pm }, session);
    assert.deepStrictEqual(restored.requestAccess, { steer: "allowed", approve: "allowed" });
    assert.isUndefined((yield* rpc.listProjectMembers({ projectId }, session)).requestAccess);
  }).pipe(Effect.provide(OrgRolePolicyEngine.layer.pipe(Layer.provideMerge(makeTestLayer())))),
);

it.effect("preserves a member's last role if their other role disappeared before removal", () =>
  Effect.gen(function* () {
    yield* runRolesMigrations();
    const store = yield* ProjectRoleStore.ProjectRoleStore;
    const rpc = yield* RolesRpc.RolesRpc;
    const projectId = ProjectId.make("alpha");
    const owner = SteeringAuthorId.make("owner");
    const actorId = SteeringAuthorId.make("colleague");
    const session = { subject: owner, scopes: [AuthOrchestrationOperateScope] };
    for (const id of [owner, actorId])
      yield* store.registerPrincipal({ actorId: id, subject: id, displayName: id });
    yield* store.setRole({ actorId: owner, projectId, role: "owner" });
    yield* store.setRole({ actorId, projectId, role: "pm" });
    yield* store.setRole({ actorId, projectId, role: "developer" });
    const remove = (expectedRoles: string[]) =>
      rpc.revokeProjectRole(
        decodeRemoval({
          actorId,
          projectId,
          role: "developer",
          expectedRoles,
          expectedExpiresAtMs: null,
        }),
        session,
      );
    yield* rpc.revokeProjectRole({ actorId, projectId, role: "pm" }, session);
    const stale = yield* Effect.exit(remove(["pm", "developer"]));
    assert.strictEqual(stale._tag, "Failure");
    const { members } = yield* rpc.listProjectMembers({ projectId }, session);
    assert.deepStrictEqual(members.find((m) => m.actorId === actorId)?.roles, ["developer"]);
    assert.isTrue((yield* remove(["developer"])).revoked);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("requires new owner review if a temporary PM role was replaced before a save", () =>
  Effect.gen(function* () {
    yield* runRolesMigrations();
    const store = yield* ProjectRoleStore.ProjectRoleStore;
    const rpc = yield* RolesRpc.RolesRpc;
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("alpha");
    const owner = SteeringAuthorId.make("owner");
    const pm = SteeringAuthorId.make("pm");
    const session = { subject: owner, scopes: [AuthOrchestrationOperateScope] };
    for (const actorId of [owner, pm])
      yield* store.registerPrincipal({ actorId, subject: actorId, displayName: actorId });
    yield* store.setRole({ projectId, actorId: owner, role: "owner" });
    const role = { projectId, actorId: pm, role: "pm" } as const;
    yield* store.setRole(role);
    yield* sql`UPDATE factory_project_memberships SET expires_at_ms=1900000000000 WHERE actor_id=${pm}`;
    const members = (yield* rpc.listProjectMembers({ projectId }, session)).members;
    const expectedExpiresAtMs =
      members.find((m) => m.actorId === pm)?.expiresAtMsByRole?.pm ?? null;
    assert.strictEqual(expectedExpiresAtMs, 1900000000000);
    const review = { ...role, expectedExpiresAtMs };
    yield* rpc.revokeProjectRole(review, session);
    yield* rpc.setProjectRole(role, session);
    const grant = { ...review, expectedSubmitWork: false, submitWork: true };
    const change = yield* Effect.exit(rpc.setProjectRole(grant, session));
    const remove = yield* Effect.exit(rpc.revokeProjectRole(review, session));
    assert.deepStrictEqual([change._tag, remove._tag], ["Failure", "Failure"]);
    const fresh = yield* rpc.setProjectRole({ ...grant, expectedExpiresAtMs: null }, session);
    assert.isTrue(fresh.member.submitWork);
    assert.isUndefined(fresh.member.expiresAtMsByRole);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("makes a reviewed temporary role permanent in one step and never revives one", () =>
  Effect.gen(function* () {
    yield* runRolesMigrations();
    const store = yield* ProjectRoleStore.ProjectRoleStore;
    const rpc = yield* RolesRpc.RolesRpc;
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("alpha");
    const owner = SteeringAuthorId.make("owner");
    const pm = SteeringAuthorId.make("pm");
    const session = { subject: owner, scopes: [AuthOrchestrationOperateScope] };
    for (const actorId of [owner, pm])
      yield* store.registerPrincipal({ actorId, subject: actorId, displayName: actorId });
    yield* store.setRole({ projectId, actorId: owner, role: "owner" });
    yield* store.setRole({ projectId, actorId: pm, role: "pm", submitWork: true });
    yield* store.setRole({ projectId, actorId: pm, role: "developer" });
    yield* sql`UPDATE factory_project_memberships SET expires_at_ms=1900000000000 WHERE actor_id=${pm} AND role='pm'`;
    yield* sql`UPDATE factory_project_memberships SET expires_at_ms=1000 WHERE actor_id=${pm} AND role='developer'`;
    yield* TestClock.adjust("2 seconds");
    const pmRole = { projectId, actorId: pm, role: "pm", permanent: true } as const;
    const failures = yield* Effect.forEach(
      [
        rpc.setProjectRole(pmRole, session),
        rpc.setProjectRole({ ...pmRole, expectedExpiresAtMs: 1900000000001 }, session),
        rpc.setProjectRole({ ...pmRole, expectedExpiresAtMs: null }, session),
        rpc.setProjectRole({ ...pmRole, role: "developer", expectedExpiresAtMs: 1000 }, session),
      ],
      Effect.exit,
    );
    assert.deepStrictEqual(
      failures.map((exit) => exit._tag),
      ["Failure", "Failure", "Failure", "Failure"],
    );
    const { member } = yield* rpc.setProjectRole(
      { ...pmRole, expectedExpiresAtMs: 1900000000000 },
      session,
    );
    assert.deepStrictEqual(member.roles, ["pm"]);
    assert.isTrue(member.submitWork);
    assert.isUndefined(member.expiresAtMsByRole);
    const listed = (yield* rpc.listProjectMembers({ projectId }, session)).members;
    assert.deepStrictEqual(
      listed.find((m) => m.actorId === pm),
      { ...member, updatedAtMs: listed.find((m) => m.actorId === pm)?.updatedAtMs ?? 0 },
    );
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("reports independent setup gaps for the current member without starting a build", () =>
  Effect.gen(function* () {
    yield* runRolesMigrations();
    const store = yield* ProjectRoleStore.ProjectRoleStore;
    const rpc = yield* RolesRpc.RolesRpc;
    const actorId = SteeringAuthorId.make("owner");
    const projectId = ProjectId.make("alpha");
    const session = { subject: "individual", scopes: [AuthOrchestrationOperateScope] };
    yield* store.registerPrincipal({ actorId, subject: session.subject, displayName: "Owner" });
    yield* store.setRole({ actorId, projectId, role: "owner" });
    const input = { projectId, readinessFor: actorId };
    const inspect = (config: Record<string, string>) =>
      rpc
        .listProjectMembers(input, session)
        .pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(config)),
        );
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA query_only = ON`;
    const fresh = yield* inspect({});
    assert.isDefined(fresh.readiness);
    const actions = {
      queueBuild: "allowed",
      publishPreview: "allowed",
      openPr: "allowed",
      deliverPr: "allowed",
      revertRun: "allowed",
    } as const;
    assert.deepStrictEqual(fresh.readiness, {
      actions,
      pullRequestTarget: false,
      proofStorage: "unavailable",
      previewHost: "local",
      localWorker: "unavailable",
      defaultProvider: "unavailable",
      defaultModelProblem: { reason: "unset" },
      defaultPricing: null,
      webBuild: "unavailable",
      workflowVersion: "unavailable",
      actorId,
      projectId,
      execution: false,
      executionServerAllowed: false,
      repository: false,
      worktree: false,
      webVerifier: false,
      webVerifierDisabledBy: "all",
      webChecksOptIn: true,
      webPreview: false,
      pullRequests: false,
    });
    const config = {
      T3CODE_FACTORY_EXECUTION_ENABLED: "1",
      T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({
        beta: { repoPath: "/private/beta", worktreeRoot: "/private/worktrees" },
      }),
      T3CODE_FACTORY_VERIFIERS_ENABLED: "1",
      T3CODE_FACTORY_WEB_VERIFIER: "0",
      T3CODE_FACTORY_GITHUB_PR_ENABLED: "1",
    };
    const { webChecksOptIn: _, ...defaults } = fresh.readiness;
    assert.deepStrictEqual((yield* inspect(config)).readiness, {
      ...defaults,
      execution: true,
      executionPinned: true,
      webVerifierDisabledBy: "web",
      pullRequests: true,
    });
    const configured = yield* inspect({
      ...config,
      T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({
        alpha: {
          repo: "private/project",
          repoPath: "/private/alpha",
          worktreeRoot: "/private/worktrees",
        },
      }),
      T3CODE_FACTORY_WEB_VERIFIER: "1",
      T3CODE_FACTORY_WEB_PREVIEW_DIR: "/private/preview",
    });
    assert.isDefined(configured.readiness);
    const { browserReady, ...setup } = configured.readiness;
    assert.isBoolean(browserReady);
    assert.deepStrictEqual(setup, {
      actions,
      pullRequestTarget: true,
      proofStorage: "unavailable",
      previewHost: "local",
      localWorker: "unavailable",
      defaultProvider: "unavailable",
      defaultModelProblem: { reason: "unset" },
      defaultPricing: null,
      webBuild: "unavailable",
      workflowVersion: "unavailable",
      actorId,
      projectId,
      execution: true,
      executionPinned: true,
      executionServerAllowed: false,
      repository: true,
      repositoryManaged: true,
      worktree: true,
      webVerifier: true,
      webPreview: true,
      pullRequests: true,
    });
    assert.notInclude(JSON.stringify(configured), "/private/");
    assert.notInclude(JSON.stringify(configured), "private/project");
    for (const [repoPath, worktreeRoot, repository, worktree] of [
      ["relative/repo", "/private/trees", false, true],
      ["/private/repo", "relative/trees", true, false],
      ["/private/repo", "/", true, false],
      ["/private/repo", "/private/repo", true, false],
      ["/private/repo", "/private/stage/../repo/builds", true, false],
      ["/private/repo", "/private/repo-builds", true, true],
    ] as const) {
      const { readiness } = yield* inspect({
        T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ alpha: { repoPath, worktreeRoot } }),
      });
      assert.strictEqual(readiness?.repository, repository, repoPath);
      assert.strictEqual(readiness?.worktree, worktree, worktreeRoot);
    }
    for (const [repo, expected] of [
      ["project", false],
      ["private/", false],
      ["private//project", false],
      ["../private/project", false],
      ["https://github.com/private/project", false],
      ["private/project?branch=main", false],
      ["git.example.org/private/project", true],
    ] as const) {
      const { readiness } = yield* inspect({
        ...config,
        T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({
          alpha: { repo, repoPath: "/private/alpha" },
        }),
      });
      assert.strictEqual(readiness?.repository, true);
      assert.strictEqual(readiness?.pullRequestTarget, expected, repo);
    }
    const readOnly = yield* rpc.listProjectMembers(input, {
      ...session,
      scopes: [AuthOrchestrationReadScope],
    });
    assert.deepStrictEqual(readOnly.readiness?.actions, {
      queueBuild: "read_only",
      publishPreview: "read_only",
      openPr: "read_only",
      deliverPr: "read_only",
      revertRun: "read_only",
    });
    const scoped = yield* inspect(config).pipe(
      Effect.provide(
        Layer.mock(OrgRolePolicyPort, {
          listPolicies: () =>
            Effect.fail(
              new OrgRolePolicyPortError({ reason: "store", message: "internal outage" }),
            ),
          authorize: ({ action }) =>
            action === "publish_preview"
              ? Effect.fail(
                  new OrgRolePolicyPortError({ reason: "store", message: "internal outage" }),
                )
              : Effect.succeed({
                  allowed: action !== "approve" && action !== "manage_fleet",
                  matchedRoles: ["owner"],
                  reason: null,
                }),
        }),
      ),
    );
    assert.isUndefined(scoped.submitterId);
    assert.deepStrictEqual(scoped.readiness?.actions, {
      queueBuild: "allowed",
      publishPreview: "unavailable",
      openPr: "allowed",
      deliverPr: "role_required",
      revertRun: "role_required",
    });
    assert.isTrue(scoped.readiness?.pullRequests);
    assert.isFalse(scoped.readiness?.pullRequestTarget);
    assert.notInclude(JSON.stringify(scoped), "internal outage");
    for (const [url, host] of [
      ["http://127.0.0.1:4100/preview", "local"],
      ["https://preview.example.invalid/site/", "external"],
      ["http://preview.example.invalid/", "invalid"],
      ["https://preview.example.invalid/site?mode=debug", "invalid"],
      ["https://preview.example.invalid/site#here", "invalid"],
      ["not a URL", "invalid"],
    ] as const) {
      const checked = yield* inspect({
        T3CODE_FACTORY_WEB_PREVIEW_DIR: "/private/preview",
        T3CODE_FACTORY_WEB_PREVIEW_BASE_URL: url,
      });
      assert.strictEqual(checked.readiness?.previewHost, host);
      assert.isTrue(checked.readiness?.webPreview);
      assert.notInclude(JSON.stringify(checked), url);
    }
    const bridge = yield* WorkflowExecutionBridge;
    const fixtures = makeFakeWorkflowDefinitionStore();
    const canary = fixtures.seedPublished(
      { ...createIntakeWorkflow(projectId), version: 4 },
      { isActive: false },
    );
    const foreign = fixtures.seedPublished(createIntakeWorkflow(ProjectId.make("beta")));
    let publication: "missing" | "canary" | "foreign" | "outage" = "missing";
    bridge.setDelegate({
      resolveEffectiveVersion: (project, workflow) => {
        assert.strictEqual(project, projectId);
        assert.strictEqual(workflow, "factory.intake.triage");
        if (publication === "missing") return Effect.succeedNone;
        if (publication === "outage")
          return Effect.fail(new FactoryAuthoringError({ reason: "store", message: "offline" }));
        return Effect.succeedSome(publication === "canary" ? canary : foreign);
      },
      startInterpretedRun: () => Effect.die("readiness cannot start work"),
      getRunNodePin: () => Effect.die("no run exists"),
    });
    assert.strictEqual((yield* inspect({})).readiness?.workflowVersion, null);
    publication = "canary";
    assert.strictEqual((yield* inspect({})).readiness?.workflowVersion, 4);
    publication = "foreign";
    assert.strictEqual((yield* inspect({})).readiness?.workflowVersion, "unavailable");
    publication = "outage";
    assert.strictEqual((yield* inspect({})).readiness?.workflowVersion, "unavailable");
    assert.isUndefined((yield* rpc.listProjectMembers({ projectId }, session)).readiness);
    const changed = { projectId, readinessFor: SteeringAuthorId.make("someone-else") };
    assert.strictEqual(
      (yield* Effect.flip(rpc.listProjectMembers(changed, session))).reason,
      "not_permitted",
    );
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("returns the current owner and permissions when ownership changes during setup", () =>
  Effect.gen(function* () {
    yield* runRolesMigrations();
    const store = yield* ProjectRoleStore.ProjectRoleStore;
    const rpc = yield* RolesRpc.RolesRpc;
    const bridge = yield* WorkflowExecutionBridge;
    const actorId = SteeringAuthorId.make("alice");
    const replacement = SteeringAuthorId.make("bob");
    const projectId = ProjectId.make("alpha");
    yield* store.setRole({ actorId, projectId, role: "owner" });
    yield* store.setRole({ actorId, projectId, role: "developer" });
    const inspect = rpc.listProjectMembers(
      { projectId, readinessFor: actorId },
      { subject: actorId, scopes: [AuthOrchestrationOperateScope] },
    );
    let transfer = true;
    bridge.setDelegate({
      resolveEffectiveVersion: () =>
        Effect.gen(function* () {
          if (transfer) {
            yield* store.setRole({ actorId: replacement, projectId, role: "owner" });
            yield* store.revokeRole({ actorId, projectId, role: "owner" });
            transfer = false;
          } else {
            yield* store.revokeRole({ actorId, projectId, role: "developer" });
          }
          return yield* Effect.succeedNone;
        }).pipe(Effect.orDie),
      startInterpretedRun: () => Effect.die("readiness cannot start work"),
      getRunNodePin: () => Effect.die("no run exists"),
    });
    const result = yield* inspect;
    assert.strictEqual(result.readiness?.actions?.queueBuild, "role_required");
    assert.strictEqual(result.readiness?.actions?.revertRun, "role_required");
    assert.strictEqual((yield* Effect.flip(inspect)).reason, "not_permitted");
    assert.deepStrictEqual(
      result.members
        .filter((member) => member.roles.includes("owner"))
        .map((member) => member.actorId),
      [replacement],
    );
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect.each(["origin", "branch", "history"] as const)(
  "stops counting a confirmed repository after the %s no longer matches intake",
  (change) =>
    Effect.gen(function* () {
      yield* runRolesMigrations();
      const store = yield* ProjectRoleStore.ProjectRoleStore;
      const rpc = yield* RolesRpc.RolesRpc;
      const actorId = SteeringAuthorId.make("pm");
      const projectId = ProjectId.make("alpha");
      const session = { subject: "principal", scopes: [AuthOrchestrationOperateScope] };
      yield* store.registerPrincipal({ actorId, subject: session.subject, displayName: "PM" });
      yield* store.setRole({ actorId, projectId, role: "pm" });
      const { config, init, git } = yield* projectFolder(projectId);
      init();
      const check = Effect.gen(function* () {
        const result = yield* rpc.listProjectMembers({ projectId, readinessFor: actorId }, session);
        assert.notInclude(JSON.stringify(result), config.repoPath);
        assert.notInclude(JSON.stringify(result), "fixture.invalid");
        const { repositoryHistoryConflict: _flag, ...oldFields } =
          FactoryRolesListProjectMembersResult.fields.readiness.schema.fields;
        const oldList = Schema.Struct({
          ...FactoryRolesListProjectMembersResult.fields,
          readiness: Schema.optionalKey(
            Schema.Struct({
              ...oldFields,
              repositoryIssue: Schema.optionalKey(Schema.Literals(["branch", "origin"])),
            }),
          ),
        });
        const old = yield* Schema.decodeEffect(oldList)(result);
        assert.strictEqual(old.readiness?.repository, result.readiness?.repository);
        return [
          yield* repositoryReady(config),
          result.readiness?.repository,
          result.readiness?.worktree,
          result.readiness?.repositoryIssue,
          result.readiness?.repositoryHistoryConflict,
        ];
      }).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({
            GH_HOST: "fixture.invalid",
            T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ alpha: config }),
          }),
        ),
      );
      assert.deepStrictEqual(yield* check, [true, true, true, undefined, undefined]);
      if (change === "history") {
        git("update-ref", "refs/remotes/origin/trunk", "HEAD");
        git("commit", "--allow-empty", "-m", "not shared");
        assert.deepStrictEqual(yield* check, [true, false, true, undefined, true]);
        return;
      }
      if (change === "origin") git("remote", "remove", "origin");
      else {
        git("branch", "-m", "renamed");
        git("tag", "trunk");
      }
      assert.deepStrictEqual(yield* check, [false, false, true, change, undefined]);
    }).pipe(
      Effect.scoped,
      Effect.provide(makeTestLayer().pipe(Layer.provideMerge(NodeServices.layer))),
    ),
);

it.effect("offers a website without a build step from the committed files", () =>
  Effect.gen(function* () {
    yield* runRolesMigrations();
    yield* runFactoryPluginMigrations();
    const sql = yield* SqlClient.SqlClient;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const store = yield* ProjectRoleStore.ProjectRoleStore;
    const rpc = yield* RolesRpc.RolesRpc;
    const actorId = SteeringAuthorId.make("owner");
    const projectId = ProjectId.make("alpha");
    const session = { subject: "principal", scopes: [AuthOrchestrationOperateScope] };
    yield* store.registerPrincipal({ actorId, subject: session.subject, displayName: "Owner" });
    yield* store.setRole({ actorId, projectId, role: "owner" });
    const { config, init, git } = yield* projectFolder(projectId);
    const answer = (confirmed: boolean) =>
      rpc.listProjectMembers({ projectId, readinessFor: actorId }, session).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({
            GH_HOST: "fixture.invalid",
            T3CODE_FACTORY_VERIFIERS_ENABLED: "1",
            ...(confirmed
              ? { T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ alpha: config }) }
              : {}),
          }),
        ),
      );
    const inspect = (confirmed: boolean) =>
      answer(confirmed).pipe(
        Effect.map(({ readiness }) => ({
          command: readiness?.webBuildCommand,
          plain: readiness?.plainSite,
          refusal: readiness?.plainSiteRefusal,
          webBuild: readiness?.webBuild,
        })),
      );
    const write = (name: string, text = "") =>
      fs.writeFileString(path.join(config.repoPath, name), text);
    const none = {
      command: undefined,
      plain: undefined,
      refusal: undefined,
      webBuild: "missing" as const,
    };
    yield* write("index.html");
    assert.deepStrictEqual(yield* inspect(false), none);
    init();
    assert.deepStrictEqual(yield* inspect(true), { ...none, refusal: { reason: "missing" } });
    for (const name of ["a.docx", "b.docx", "c.docx", "d.docx", ".env"]) yield* write(name);
    git("add", ".");
    git("commit", "-m", "Site");
    const plain = { leftOut: 4, leftOutNames: ["a.docx", "b.docx", "c.docx"] };
    assert.deepStrictEqual(yield* inspect(false), { ...none, plain });
    assert.deepStrictEqual(yield* inspect(true), { ...none, plain });
    yield* sql`INSERT INTO factory_plugins VALUES ('factory.verifier.web','1','verifier','[]','[]','{}',1)`;
    const saved = JSON.stringify({
      schemaVersion: 1,
      platform: "web",
      presetId: "web",
      buildCommand: "static",
      previewCommand: "node preview.mjs",
      targetUrl: "http://localhost:4173/",
      accountProvider: { mode: "none" },
      login: { mode: "none" },
    });
    yield* sql`INSERT INTO factory_plugin_project_bindings
      (project_id,plugin_name,enabled,config_json,secret_bindings_json,updated_at_ms)
      VALUES ('alpha','factory.verifier.web',1,${saved},'{}',1)`;
    assert.deepStrictEqual(yield* inspect(true), { ...none, plain, webBuild: "configured" });
    const configured = { ...none, webBuild: "configured" as const };
    // Only the commit counts, as in the check itself.
    yield* write("build.mjs");
    assert.deepStrictEqual(yield* inspect(true), { ...configured, plain });
    const commit = () => {
      git("add", "--all");
      git("commit", "-m", "Change");
    };
    commit();
    assert.deepStrictEqual(yield* inspect(true), { ...configured, command: "node build.mjs" });
    yield* fs.remove(path.join(config.repoPath, "build.mjs"));
    yield* write("contact.php");
    commit();
    const refusal = { reason: "server" as const, file: "contact.php" };
    assert.deepStrictEqual(yield* inspect(true), { ...configured, refusal });
    yield* sql`UPDATE factory_plugin_project_bindings
      SET config_json = json_set(config_json, '$.buildCommand', 'node build.mjs')`;
    assert.deepStrictEqual(yield* inspect(true), configured);
    yield* sql`UPDATE factory_plugin_project_bindings
      SET config_json = json_set(config_json, '$.buildCommand', 'static')`;
    const loseTree = () => {
      const tree = String(git("rev-parse", "HEAD^{tree}")).trim();
      return fs.remove(
        path.join(config.repoPath, ".git", "objects", tree.slice(0, 2), tree.slice(2)),
        { force: true },
      );
    };
    const first = String(git("rev-parse", "HEAD")).trim();
    yield* write("contact.php", "changed");
    commit();
    yield* loseTree();
    const unread = { ...configured, refusal: { reason: "unread" as const } };
    assert.deepStrictEqual(yield* inspect(true), unread);
    // Read once for each commit, so the answer for the first one is still there.
    git("update-ref", "HEAD", first);
    yield* loseTree();
    assert.deepStrictEqual(yield* inspect(true), { ...configured, refusal });
    // An app from before a new reason still reads the rest of the setup.
    const wire = yield* encodeMembers(yield* answer(true));
    const later = { reason: "from-a-later-server" };
    const { readiness } = yield* decodeMembers({
      ...wire,
      readiness: { ...wire.readiness, plainSiteRefusal: later },
    });
    assert.strictEqual(readiness?.webBuild, "configured");
    assert.deepStrictEqual(readiness?.plainSiteRefusal, later);
  }).pipe(
    Effect.scoped,
    Effect.provide(makeTestLayer().pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);

it.effect("checks local project directories without creating a checkout or staging a preview", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tmp = yield* fs.makeTempDirectoryScoped({ directory: "/tmp", prefix: "team-setup-" });
    const repoPath = path.join(tmp, "project");
    const worktreeRoot = path.join(tmp, "builds", "trees");
    const preview = path.join(tmp, "previews");
    yield* runRolesMigrations();
    const store = yield* ProjectRoleStore.ProjectRoleStore;
    const rpc = yield* RolesRpc.RolesRpc;
    const actorId = SteeringAuthorId.make("pm");
    const projectId = ProjectId.make("alpha");
    const session = { subject: "principal", scopes: [AuthOrchestrationOperateScope] };
    yield* store.registerPrincipal({ actorId, subject: session.subject, displayName: "Member" });
    yield* store.setRole({ actorId, projectId, role: "pm" });
    const check = rpc.listProjectMembers({ projectId, readinessFor: actorId }, session).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ alpha: { repoPath, worktreeRoot } }),
          T3CODE_FACTORY_WEB_PREVIEW_DIR: preview,
        }),
      ),
      Effect.map(({ readiness }) => {
        assert.notInclude(JSON.stringify(readiness), tmp);
        return [readiness?.repository, readiness?.worktree, readiness?.webPreview];
      }),
    );
    assert.deepStrictEqual(yield* check, [false, true, true]);
    assert.isEmpty(yield* fs.readDirectory(tmp));
    yield* fs.makeDirectory(repoPath);
    yield* fs.writeFileString(path.dirname(worktreeRoot), "occupied");
    yield* fs.writeFileString(preview, "occupied");
    assert.deepStrictEqual(yield* check, [false, false, false]);
    const metadata = path.join(repoPath, ".git");
    yield* fs.makeDirectory(path.join(metadata, "objects"), { recursive: true });
    yield* fs.makeDirectory(path.join(metadata, "refs"));
    yield* fs.writeFileString(path.join(metadata, "HEAD"), "1".repeat(40) + "\n");
    assert.deepStrictEqual(yield* check, [false, false, false]);
    yield* fs.remove(path.dirname(worktreeRoot));
    yield* fs.symlink(repoPath, path.dirname(worktreeRoot));
    assert.deepStrictEqual(yield* check, [false, false, false]);
    yield* fs.remove(path.dirname(worktreeRoot));
    yield* fs.remove(preview);
    const absent = path.join(tmp, "missing");
    yield* fs.symlink(absent, path.dirname(worktreeRoot));
    yield* fs.symlink(absent, preview);
    assert.deepStrictEqual(yield* check, [false, false, false]);
    yield* fs.remove(path.dirname(worktreeRoot));
    yield* fs.remove(preview);
    yield* fs.makeDirectory(path.dirname(worktreeRoot));
    yield* fs.symlink(absent, path.join(path.dirname(worktreeRoot), ".git"));
    assert.deepStrictEqual(yield* check, [false, false, true]);
    yield* fs.remove(path.dirname(worktreeRoot), { recursive: true });
    assert.deepStrictEqual(yield* check, [false, true, true]);
    assert.deepStrictEqual(yield* fs.readDirectory(tmp), ["project"]);
    yield* fs.makeDirectory(worktreeRoot, { recursive: true });
    yield* fs.makeDirectory(preview);
    for (const child of [".verified", ".preview-index"]) {
      const collision = path.join(preview, child);
      yield* fs.writeFileString(collision, "existing");
      assert.deepStrictEqual(yield* check, [false, true, false]);
      assert.strictEqual(yield* fs.readFileString(collision), "existing");
      yield* fs.remove(collision);
    }
    assert.isEmpty(yield* fs.readDirectory(preview));
    for (const dir of [worktreeRoot, preview]) {
      yield* fs.chmod(dir, 0o600);
      const readiness = yield* check.pipe(Effect.ensuring(fs.chmod(dir, 0o700).pipe(Effect.orDie)));
      assert.deepStrictEqual(readiness, [false, dir !== worktreeRoot, dir !== preview]);
    }
    assert.deepStrictEqual(yield* check, [false, true, true]);
  }).pipe(Effect.provide(makeTestLayer().pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect(
  "checks protected local proof storage without staging a proof or creating directories",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fs.makeTempDirectoryScoped({ directory: "/tmp", prefix: "team-proof-" });
      yield* Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig;
        const factory = path.join(stateDir, "factory");
        const evidence = path.join(factory, "evidence");
        yield* runRolesMigrations();
        const store = yield* ProjectRoleStore.ProjectRoleStore;
        const rpc = yield* RolesRpc.RolesRpc;
        const actorId = SteeringAuthorId.make("pm");
        const projectId = ProjectId.make("alpha");
        const session = { subject: "principal", scopes: [AuthOrchestrationOperateScope] };
        yield* store.registerPrincipal({
          actorId,
          subject: session.subject,
          displayName: "Member",
        });
        yield* store.setRole({ actorId, projectId, role: "pm" });
        const check = () =>
          rpc.listProjectMembers({ projectId, readinessFor: actorId }, session).pipe(
            Effect.map((result) => {
              assert.notInclude(JSON.stringify(result), tmp);
              return result.readiness?.proofStorage;
            }),
          );
        assert.strictEqual(yield* check(), "protected");
        assert.isFalse(yield* fs.exists(factory));
        yield* fs.chmod(stateDir, 0o755);
        assert.strictEqual(yield* check(), "permissions");
        yield* fs.chmod(stateDir, 0o700);
        yield* fs.makeDirectory(factory);
        yield* fs.writeFileString(evidence, "existing");
        assert.strictEqual(yield* check(), "inaccessible");
        assert.strictEqual(yield* fs.readFileString(evidence), "existing");
        yield* fs.remove(evidence);
        yield* fs.symlink(tmp, evidence);
        assert.strictEqual(yield* check(), "inaccessible");
        yield* fs.remove(evidence);
        yield* fs.makeDirectory(evidence);
        assert.strictEqual(yield* check(), "protected");
        assert.isEmpty(yield* fs.readDirectory(evidence));
        yield* fs.chmod(evidence, 0o600);
        const inaccessible = yield* check().pipe(
          Effect.ensuring(fs.chmod(evidence, 0o700).pipe(Effect.orDie)),
        );
        assert.strictEqual(inaccessible, "inaccessible");
      }).pipe(
        Effect.provide(makeTestLayer().pipe(Layer.provideMerge(ServerConfig.layerTest(tmp, tmp)))),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("names a waiting builder only to someone who can choose where builds run", () =>
  Effect.gen(function* () {
    yield* runRolesMigrations();
    yield* runFleetMigrations();
    yield* runFactoryExecutionMigrations();
    const store = yield* ProjectRoleStore.ProjectRoleStore;
    const rpc = yield* RolesRpc.RolesRpc;
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("alpha");
    const serverOwner = SteeringAuthorId.make("server-owner");
    const serverOnly = SteeringAuthorId.make("server-only");
    const projectOwner = SteeringAuthorId.make("project-owner");
    const pm = SteeringAuthorId.make("pm");
    for (const actorId of [serverOwner, serverOnly, projectOwner, pm])
      yield* store.registerPrincipal({
        actorId,
        subject: actorId,
        displayName: actorId,
        globalOperator: actorId === serverOwner || actorId === serverOnly,
      });
    for (const actorId of [serverOwner, projectOwner])
      yield* store.setRole({ projectId, actorId, role: "owner" });
    yield* store.setRole({ projectId, actorId: pm, role: "pm" });
    yield* sql`INSERT INTO factory_fleet_workers(worker_id,host_name,os,labels_json,allowed_project_ids_json,
      capabilities_json,interactive_slots_total,headless_slots_total,status,isolation_mode,enrolled_at_ms)
      VALUES ('builder','workshop','macos','{"dispatch":"distributed"}','["alpha"]',
      '["node.build"]',0,1,'active','one_worker_per_project',0)`;
    yield* sql`INSERT INTO factory_builder_reports(worker_id,route,signed_in,reported_at_ms)
      VALUES ('builder','{"projectId":"alpha","model":"gpt-5.4"}',1,0)`;
    const read = (actorId: SteeringAuthorId, operates = true) => {
      const session = {
        subject: actorId,
        scopes: operates ? [AuthOrchestrationOperateScope] : [AuthOrchestrationReadScope],
      };
      return Effect.all([
        rpc.listProjectMembers({ projectId, readinessFor: actorId }, session),
        rpc.listProjectMembers({ projectId, submissionFor: actorId }, session),
      ]);
    };
    for (const result of yield* read(serverOwner))
      assert.strictEqual(result.idleBuilder, "workshop");
    for (const hidden of [
      yield* read(serverOnly),
      yield* read(projectOwner),
      yield* read(pm),
      yield* read(serverOwner, false),
    ])
      for (const result of hidden) {
        assert.notProperty(result, "idleBuilder");
        assert.notInclude(JSON.stringify(result), "workshop");
      }
  }).pipe(
    Effect.provide(makeTestLayer()),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({
        T3CODE_FACTORY_DEFAULT_PROVIDER: "codex",
        T3CODE_FACTORY_DEFAULT_MODEL: "gpt-5.4",
      }),
    ),
  ),
);
it.effect("checks local headless slots without registering, reserving or exposing a worker", () =>
  Effect.gen(function* () {
    yield* runRolesMigrations();
    yield* runFleetMigrations();
    const store = yield* ProjectRoleStore.ProjectRoleStore;
    const rpc = yield* RolesRpc.RolesRpc;
    const sql = yield* SqlClient.SqlClient;
    const actorId = SteeringAuthorId.make("pm");
    const projectId = ProjectId.make("alpha");
    const session = { subject: "principal", scopes: [AuthOrchestrationOperateScope] };
    yield* store.registerPrincipal({ actorId, subject: session.subject, displayName: "Member" });
    yield* store.setRole({ actorId, projectId, role: "pm" });
    const check = () =>
      rpc.listProjectMembers({ projectId, readinessFor: actorId }, session).pipe(
        Effect.map(({ readiness }) => {
          assert.notInclude(JSON.stringify(readiness), "private");
          return readiness?.localWorker;
        }),
      );
    assert.strictEqual(yield* check(), "on_demand");
    assert.isEmpty(yield* sql`SELECT worker_id FROM factory_fleet_workers`);
    yield* sql`INSERT INTO factory_fleet_workers(worker_id,host_name,os,labels_json,allowed_project_ids_json,
      capabilities_json,interactive_slots_total,headless_slots_total,status,isolation_mode,enrolled_at_ms)
      VALUES ('worker:local-coordinator','private-host','macos','{}','["private-project"]',
      '["headless.build"]',1,1,'active','one_worker_per_project',0)`;
    assert.strictEqual(yield* check(), "restricted");
    yield* sql`UPDATE factory_fleet_workers SET allowed_project_ids_json='["alpha"]', status='draining'`;
    assert.strictEqual(yield* check(), "inactive");
    yield* sql`UPDATE factory_fleet_workers SET status='active',health_note='health:sleep:private'`;
    assert.strictEqual(yield* check(), "inactive");
    yield* sql`UPDATE factory_fleet_workers SET health_note='health:screen_lock',headless_slots_total=0`;
    assert.strictEqual(yield* check(), "inactive");
    yield* sql`UPDATE factory_fleet_workers SET headless_slots_total=1`;
    assert.strictEqual(yield* check(), "available");
    yield* sql`UPDATE factory_fleet_workers SET labels_json='{"dispatch":"distributed"}'`;
    assert.strictEqual(yield* check(), "inactive");
    yield* sql`UPDATE factory_fleet_workers SET labels_json='{}'`;
    yield* runSchedulerMigrations();
    yield* sql`INSERT INTO factory_scheduler_slots(slot_id,worker_id,pool_kind,occupied_by_request_id,
      occupied_by_run_id,occupied_by_step_id,occupied_by_project_id,assigned_at_ms) VALUES
      ('slot:local:s','worker:local-coordinator','headless','private-request','r','s','private-project',0),
      ('slot:local:i','worker:local-coordinator','interactive','other','run','step','alpha',0)`;
    assert.strictEqual(yield* check(), "busy");
    yield* sql`INSERT INTO factory_fleet_leases (lease_id,worker_id,project_id,request_id,run_id,step_id,
      attempt_id,slot_id,pool_kind,fence_token,emitter_id,emitter_epoch,acquired_at_ms,expires_at_ms,active)
      VALUES ('occupied','worker:local-coordinator','private-project','private-request','r','s','a','slot:local:s','headless',1,'e',1,0,100,1)`;
    yield* sql`UPDATE factory_fleet_workers SET headless_slots_total=2`;
    assert.strictEqual(yield* check(), "available");
    yield* sql`DELETE FROM factory_scheduler_slots WHERE pool_kind='headless'`;
    yield* sql`UPDATE factory_fleet_workers SET headless_slots_total=1`;
    yield* sql`PRAGMA query_only = ON`;
    assert.strictEqual(yield* check(), "busy");
    yield* TestClock.adjust(100);
    assert.strictEqual(yield* check(), "available");
    assert.lengthOf(yield* sql`SELECT lease_id FROM factory_fleet_leases`, 1);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "checks only the signed-in member's default model and tariff from cached providers",
  () => {
    const provider = (instanceId: string): ServerProvider => ({
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "1970-01-01T00:00:00.000Z",
      version: "1.0.0",
      models: [
        {
          slug: "gpt-5-codex",
          name: "Codex",
          isCustom: false,
          capabilities: null,
          aliases: ["custom-model", "gpt-6.2-astra"],
        },
      ],
      slashCommands: [],
      skills: [],
    });
    const first = provider("first_private");
    const second = provider("second_private");
    let providers = [first, second];
    return Effect.gen(function* () {
      yield* runRolesMigrations();
      const store = yield* ProjectRoleStore.ProjectRoleStore;
      const rpc = yield* RolesRpc.RolesRpc;
      const actorId = SteeringAuthorId.make("operator");
      const projectId = ProjectId.make("alpha");
      const session = { subject: "operator", scopes: [AuthOrchestrationOperateScope] };
      yield* store.registerPrincipal({
        actorId,
        subject: session.subject,
        displayName: "Operator",
      });
      yield* store.setRole({ actorId, projectId, role: "pm" });
      const inspect = (pins?: string, model = "gpt-5-codex") =>
        rpc.listProjectMembers({ projectId, readinessFor: actorId }, session).pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({
              T3CODE_FACTORY_DEFAULT_PROVIDER: "codex",
              T3CODE_FACTORY_DEFAULT_MODEL: model,
              ...(pins === undefined ? {} : { T3CODE_FACTORY_MEMBER_PROVIDERS: pins }),
            }),
          ),
          Effect.map((result) => result.readiness),
        );
      const mine = { projectId, actorId, providerFamily: "codex", instanceId: first.instanceId };
      assert.strictEqual((yield* inspect())?.defaultProvider, "ambiguous");
      for (const pins of [
        "",
        "invalid",
        JSON.stringify([{ ...mine, actorId: "other" }]),
        JSON.stringify([{ ...mine, projectId: "other" }]),
      ])
        assert.strictEqual((yield* inspect(pins))?.defaultProvider, "unassigned");
      const pins = JSON.stringify([mine]);
      const ready = yield* inspect(pins);
      assert.strictEqual(ready?.defaultProvider, "configured");
      assert.deepStrictEqual(ready?.defaultPricing, {
        inputUsdPer1M: 1.25,
        outputUsdPer1M: 10,
        cachedInputUsdPer1M: 0.125,
      });
      assert.notInclude(JSON.stringify(ready), "_private");
      const unpriced = yield* inspect(pins, "custom-model");
      assert.strictEqual(unpriced?.defaultProvider, "configured");
      assert.isNull(unpriced?.defaultPricing);
      assert.notInclude(JSON.stringify(unpriced), "custom-model");
      const redirected = yield* inspect(pins, "gpt-6.2-astra");
      assert.strictEqual(redirected?.defaultProvider, "configured");
      assert.isNull(redirected?.defaultPricing);
      const notOffered = yield* inspect(pins, "claude-sonnet-4-5");
      assert.strictEqual(notOffered?.defaultProvider, "unsupported");
      // Which model is configured stays with the project's owners.
      assert.isUndefined(notOffered?.defaultModelProblem);
      assert.notInclude(JSON.stringify(notOffered), "claude-sonnet-4-5");
      const unset = yield* inspect(pins, " ");
      assert.strictEqual(unset?.defaultProvider, "unsupported");
      assert.isUndefined(unset?.defaultModelProblem);
      assert.isUndefined(ready?.defaultModelProblem);
      providers = [{ ...first, enabled: false }, second];
      assert.strictEqual((yield* inspect(pins))?.defaultProvider, "unsupported");
      assert.strictEqual((yield* inspect())?.defaultProvider, "configured");
      providers = [{ ...first, supportedRuntimeModes: ["approval-required"] }];
      assert.strictEqual((yield* inspect(pins))?.defaultProvider, "unsupported");
    }).pipe(Effect.provide(makeTestLayer(() => providers)));
  },
);

it.effect(
  "shows owners the models they can choose, and the project's choice wins over the server's",
  () => {
    const codex: ServerProvider = {
      instanceId: ProviderInstanceId.make("codex_private"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "1970-01-01T00:00:00.000Z",
      version: "1.0.0",
      models: [
        { slug: "gpt-5-codex", name: "Codex", isCustom: false, capabilities: null },
        { slug: "unpriced-model", name: "Unpriced", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    };
    return Effect.gen(function* () {
      yield* runRolesMigrations();
      yield* runFactoryPluginMigrations();
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProjectRoleStore.ProjectRoleStore;
      const rpc = yield* RolesRpc.RolesRpc;
      const projectId = ProjectId.make("alpha");
      const member = (name: string, role: "owner" | "pm") =>
        Effect.gen(function* () {
          const actorId = SteeringAuthorId.make(name);
          yield* store.registerPrincipal({ actorId, subject: name, displayName: name });
          yield* store.setRole({ actorId, projectId, role });
          return actorId;
        });
      const owner = yield* member("owner", "owner");
      const pm = yield* member("pm", "pm");
      const inspect = (actorId: SteeringAuthorId) =>
        rpc
          .listProjectMembers(
            { projectId, readinessFor: actorId },
            { subject: actorId, scopes: [AuthOrchestrationOperateScope] },
          )
          .pipe(
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromUnknown({
                T3CODE_FACTORY_DEFAULT_PROVIDER: "codex",
                T3CODE_FACTORY_DEFAULT_MODEL: "gpt-5-codex",
              }),
            ),
            Effect.map((result) => result.readiness),
          );

      const server = yield* inspect(owner);
      assert.deepStrictEqual(server?.defaultModel, {
        providerFamily: "codex",
        model: "gpt-5-codex",
        source: "server",
      });
      assert.deepStrictEqual(server?.modelChoices, [
        {
          providerFamily: "codex",
          model: "gpt-5-codex",
          label: "Codex",
          priced: true,
          builtInPrice: { inputUsdPer1M: 1.25, outputUsdPer1M: 10, cachedInputUsdPer1M: 0.125 },
        },
        { providerFamily: "codex", model: "unpriced-model", label: "Unpriced", priced: false },
      ]);
      const forPm = yield* inspect(pm);
      assert.isUndefined(forPm?.defaultModel);
      assert.isUndefined(forPm?.modelChoices);
      assert.isNotNull(forPm?.defaultPricing);

      yield* sql`INSERT INTO factory_plugins VALUES ('factory.builder.model','1','harness','[]','[]','{}',1)`;
      const choose = (enabled: number, requiresReview = 0) =>
        sql`INSERT OR REPLACE INTO factory_plugin_project_bindings
          (project_id,plugin_name,enabled,config_json,secret_bindings_json,updated_at_ms,requires_review)
          VALUES ('alpha','factory.builder.model',${enabled},
            ${JSON.stringify({ providerFamily: "codex", model: "unpriced-model" })},'{}',7,${requiresReview})`;
      yield* choose(1);
      const project = yield* inspect(owner);
      assert.deepStrictEqual(project?.defaultModel, {
        providerFamily: "codex",
        model: "unpriced-model",
        source: "project",
        updatedAtMs: 7,
      });
      assert.isNull(project?.defaultPricing);
      yield* runFactoryExecutionMigrations();
      yield* sql`INSERT INTO factory_model_prices VALUES ('codex','unpriced-model',2,0.2,6,0,1)`;
      const priced = yield* inspect(owner);
      assert.deepStrictEqual(priced?.defaultPricing, {
        inputUsdPer1M: 2,
        cachedInputUsdPer1M: 0.2,
        outputUsdPer1M: 6,
        supplied: true,
      });
      assert.isTrue(priced?.modelChoices?.[1]?.priced);
      assert.strictEqual(priced?.modelChoices?.[1]?.suppliedPrice?.updatedAtMs, 1);
      for (const [enabled, review] of [
        [0, 0],
        [1, 1],
      ] as const) {
        yield* choose(enabled, review);
        assert.strictEqual((yield* inspect(owner))?.defaultModel?.source, "server");
      }
    }).pipe(Effect.provide(makeTestLayer(() => [codex])));
  },
);

it.effect(
  "suggests only a fixed web build recipe for an unbound project without running scripts",
  () =>
    Effect.gen(function* () {
      yield* runRolesMigrations();
      yield* runFactoryPluginMigrations();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const store = yield* ProjectRoleStore.ProjectRoleStore;
      const rpc = yield* RolesRpc.RolesRpc;
      const actorId = SteeringAuthorId.make("owner");
      const projectId = ProjectId.make("alpha");
      const session = { subject: "individual", scopes: [AuthOrchestrationOperateScope] };
      yield* store.registerPrincipal({ actorId, subject: session.subject, displayName: "Owner" });
      yield* store.setRole({ actorId, projectId, role: "owner" });
      const { config, init, git } = yield* projectFolder(projectId);
      const { repoPath } = config;
      init();
      const inspectProject = rpc
        .listProjectMembers({ projectId, readinessFor: actorId }, session)
        .pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({
              GH_HOST: "fixture.invalid",
              T3CODE_FACTORY_VERIFIERS_ENABLED: "1",
              T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ alpha: config }),
            }),
          ),
        );
      const inspect = Effect.sync(() => {
        git("add", "--all");
        git("commit", "--allow-empty", "-m", "Change");
      }).pipe(
        Effect.andThen(inspectProject),
        Effect.map(({ readiness }) => {
          assert.notInclude(JSON.stringify(readiness), repoPath);
          assert.notInclude(JSON.stringify(readiness), "sensitive");
          return readiness?.webBuildCommand;
        }),
      );
      const suggestion = inspectProject.pipe(
        Effect.map((result) => result.readiness?.suggestedProducts),
      );
      assert.isNull(yield* suggestion);
      const entry = path.join(repoPath, "index.html");
      yield* fs.writeFileString(entry, "");
      assert.strictEqual(yield* suggestion, "web");
      yield* fs.makeDirectory(path.join(repoPath, "ios"));
      assert.strictEqual(yield* suggestion, "both");
      yield* fs.remove(entry);
      assert.strictEqual(yield* suggestion, "phone");
      assert.isUndefined((yield* inspectProject).projectProducts);
      assert.isUndefined(yield* inspect);
      const script = path.join(repoPath, "build.mjs");
      yield* fs.writeFileString(script, "throw Error('never run')");
      assert.strictEqual(yield* inspect, "node build.mjs");
      yield* fs.remove(script);
      const manifest = path.join(repoPath, "package.json");
      const contents = JSON.stringify({ scripts: { build: "vite build --mode sensitive" } });
      const outside = path.join(path.dirname(repoPath), "outside");
      yield* fs.writeFileString(outside, contents);
      yield* fs.symlink(outside, manifest);
      assert.isUndefined(yield* inspect);
      yield* fs.writeFileString(script, "throw Error('never run')");
      assert.strictEqual(yield* inspect, "node build.mjs");
      yield* fs.remove(manifest);
      yield* fs.writeFileString(manifest, contents.padEnd(512 * 1024 + 1));
      assert.strictEqual(yield* inspect, "node build.mjs");
      yield* fs.writeFileString(manifest, contents);
      assert.strictEqual(yield* inspect, "npm run build");
      yield* fs.writeFileString(path.join(repoPath, "package-lock.json"), "{}");
      assert.strictEqual(yield* inspect, "npm ci && npm run build");
      yield* fs.remove(script);
      yield* fs.writeFileString(manifest, "{");
      assert.isUndefined(yield* inspect);
    }).pipe(
      Effect.scoped,
      Effect.provide(makeTestLayer().pipe(Layer.provideMerge(NodeServices.layer))),
    ),
);

it.effect(
  "checks the project's enabled web preset and supported build command without executing it",
  () =>
    Effect.gen(function* () {
      yield* runRolesMigrations();
      yield* runFactoryPluginMigrations();
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProjectRoleStore.ProjectRoleStore;
      const rpc = yield* RolesRpc.RolesRpc;
      const actorId = SteeringAuthorId.make("operator");
      const projectId = ProjectId.make("alpha");
      const session = { subject: "operator", scopes: [AuthOrchestrationOperateScope] };
      yield* store.registerPrincipal({
        actorId,
        subject: session.subject,
        displayName: "Operator",
      });
      yield* store.setRole({ actorId, projectId, role: "owner" });
      const inspect = () => rpc.listProjectMembers({ projectId, readinessFor: actorId }, session);
      yield* sql`INSERT INTO factory_plugins VALUES ('factory.verifier.web','1','verifier','[]','[]','{}',1)`;
      yield* sql`INSERT INTO factory_plugins VALUES ('factory.verifier.ios','1','verifier','[]','[]','{}',1),
        ('factory.verifier.android','1','verifier','[]','[]','{}',1)`;
      yield* sql`INSERT INTO factory_plugin_project_bindings
        (project_id,plugin_name,enabled,config_json,secret_bindings_json,updated_at_ms)
        VALUES ('alpha','factory.verifier.ios',1,'{}','{}',1), ('beta','factory.verifier.android',1,'{}','{}',1)`;
      const mobile = yield* inspect();
      assert.strictEqual(mobile.mobileVerifiers?.ios, "server");
      assert.deepInclude(mobile.readiness, { mobileVerifierBindings: ["ios"] });
      const bind = (
        project: string,
        command: string,
        enabled = 1,
        requiresReview = 0,
        targetUrl = "http://localhost:4173/",
      ) => {
        const config = {
          schemaVersion: 1,
          platform: "web",
          presetId: "internal-preset",
          buildCommand: command,
          previewCommand: "node preview.mjs",
          targetUrl,
          accountProvider: { mode: "none" },
          login: { mode: "none" },
        };
        return sql`INSERT OR REPLACE INTO factory_plugin_project_bindings
          (project_id,plugin_name,enabled,config_json,secret_bindings_json,updated_at_ms,requires_review)
          VALUES (${project},'factory.verifier.web',${enabled},${JSON.stringify(config)},'{}',1,${requiresReview})`;
      };
      yield* bind("beta", "npm run build");
      assert.strictEqual((yield* inspect()).readiness?.webBuild, "missing");
      yield* bind("alpha", "npm run build", 0);
      const disabled = (yield* inspect()).readiness;
      assert.strictEqual(disabled?.webBuild, "disabled");
      assert.strictEqual(disabled?.webBindingUpdatedAtMs, 1);
      assert.isUndefined(disabled?.webBuildIssue);
      yield* bind("alpha", "npm run build", 0, 1);
      assert.strictEqual((yield* inspect()).readiness?.webBuild, "review");
      yield* bind("alpha", "npm install", 0, 1);
      const review = (yield* inspect()).readiness;
      assert.strictEqual(review?.webBuild, "review");
      assert.strictEqual(review?.webBuildIssue, "command");
      assert.notInclude(JSON.stringify(review), "npm install");
      for (const command of ["", "true", "npm install", "node build.mjs && npm run build"]) {
        yield* bind("alpha", command);
        assert.strictEqual((yield* inspect()).readiness?.webBuild, "invalid");
      }
      yield* bind("alpha", "node build.mjs", 1, 0, "file:///private");
      assert.strictEqual((yield* inspect()).readiness?.webBuild, "invalid");
      assert.strictEqual((yield* inspect()).readiness?.webBuildIssue, "url");
      yield* sql`UPDATE factory_plugin_project_bindings SET config_json='{}', updated_at_ms=8 WHERE project_id='alpha'`;
      const malformed = (yield* inspect()).readiness;
      assert.strictEqual(malformed?.webBuildIssue, "preset");
      assert.strictEqual(malformed?.webBindingUpdatedAtMs, 8);
      for (const command of ["node build.mjs", "npm ci && npm run build"]) {
        yield* bind("alpha", command);
        const result = yield* inspect();
        assert.strictEqual(result.readiness?.webBuild, "configured");
        assert.notInclude(JSON.stringify(result), command);
        assert.notInclude(JSON.stringify(result), "internal-preset");
        assert.notInclude(JSON.stringify(result), "localhost");
      }
      yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT, deleted_at TEXT)`;
      yield* sql`INSERT INTO projection_projects VALUES ('alpha', '/private/checkout', NULL)`;
      const detached = yield* inspect().pipe(
        Effect.updateContext((context: Context.Context<SqlClient.SqlClient>) =>
          Context.omit(SqlClient.SqlClient)(context),
        ),
      );
      assert.strictEqual(detached.readiness?.webBuild, "configured");
      assert.strictEqual(detached.readiness?.repository, false);
      assert.strictEqual(detached.readiness?.localRepository, undefined);
      assert.strictEqual(detached.readiness?.worktree, false);
      assert.notInclude(JSON.stringify(detached), "/private/checkout");
      yield* sql`INSERT INTO factory_plugins VALUES ('factory.workspace.repository','1','harness','[]','[]','{}',1)`;
      const workspace = JSON.stringify({
        repo: "",
        repoPath: "/private/checkout",
        baseBranch: "main",
        worktreeRoot: "/private/worktrees",
      });
      yield* sql`INSERT INTO factory_plugin_project_bindings
          (project_id,plugin_name,enabled,config_json,secret_bindings_json,updated_at_ms,requires_review)
          VALUES ('alpha','factory.workspace.repository',1,${workspace},'{}',1,0)`;
      const confirmed = yield* inspect();
      assert.strictEqual(confirmed.readiness?.repository, true);
      assert.strictEqual(confirmed.readiness?.localRepository, true);
      assert.strictEqual(confirmed.readiness?.worktree, true);
      assert.notInclude(JSON.stringify(confirmed), "/private/checkout");
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "implements whoami, listProjectMembers, setProjectRole, and revokeProjectRole with strict ACL",
  () =>
    Effect.gen(function* () {
      yield* runRolesMigrations();
      const store = yield* ProjectRoleStore.ProjectRoleStore;
      const rpc = yield* RolesRpc.RolesRpc;

      const projectAlpha = ProjectId.make("project-alpha");
      const projectBeta = ProjectId.make("project-beta");

      const ownerAlpha = SteeringAuthorId.make("owner-alpha");
      const alice = SteeringAuthorId.make("pm-alice");
      const bob = SteeringAuthorId.make("pm-bob");

      const fresh = yield* Effect.flip(
        rpc.whoami({}, { subject: "subj-unknown", scopes: [AuthOrchestrationOperateScope] }),
      );
      assert.strictEqual(fresh.reason, "not_found");
      assert.isTrue(fresh.initialOwnerRequired);
      assert.notInclude(fresh.message, "subj-unknown");

      yield* store.registerPrincipal({
        subject: "subj-owner-alpha",
        actorId: ownerAlpha,
        displayName: "Owner Alpha",
      });
      yield* store.registerPrincipal({
        subject: "subj-alice",
        actorId: alice,
        displayName: "PM Alice",
      });
      yield* store.registerPrincipal({
        subject: "subj-bob",
        actorId: bob,
        displayName: "PM Bob",
      });
      yield* store.setRole({ projectId: projectAlpha, actorId: ownerAlpha, role: "owner" });
      yield* store.setRole({ projectId: projectBeta, actorId: bob, role: "pm" });

      const ownerSession = {
        subject: "subj-owner-alpha",
        scopes: [AuthOrchestrationOperateScope],
      } as const;
      const aliceSession = {
        subject: "subj-alice",
        scopes: [AuthOrchestrationOperateScope],
      } as const;
      const bobSession = {
        subject: "subj-bob",
        scopes: [AuthOrchestrationOperateScope],
      } as const;
      const mcpSession = {
        subject: MCP_CLIENT_SUBJECT,
        scopes: [AuthOrchestrationOperateScope],
      } as const;

      // 1. whoami
      const whoamiOwner = yield* rpc.whoami({}, ownerSession);
      assert.strictEqual(whoamiOwner.principal.actorId, ownerAlpha);
      assert.deepStrictEqual(whoamiOwner.principal.rolesByProject[projectAlpha], ["owner"]);

      const mcpErr = yield* rpc.whoami({}, mcpSession).pipe(Effect.flip);
      assert.strictEqual(mcpErr.reason, "not_permitted");

      const unknownErr = yield* rpc
        .whoami({}, { subject: "subj-unknown", scopes: [AuthOrchestrationOperateScope] })
        .pipe(Effect.flip);
      assert.strictEqual(unknownErr.reason, "not_found");
      assert.isUndefined(unknownErr.initialOwnerRequired);
      assert.notInclude(unknownErr.message, "subj-unknown");

      // 2. setProjectRole: owner grants PM role to Alice on project-alpha; Bob is refused with owner_required.
      const bobSetErr = yield* rpc
        .setProjectRole(
          {
            projectId: projectAlpha,
            actorId: bob,
            role: "developer",
          },
          bobSession,
        )
        .pipe(Effect.flip);
      assert.strictEqual(bobSetErr.reason, "owner_required");

      const unregistered = yield* Effect.flip(
        rpc.setProjectRole(
          {
            projectId: projectAlpha,
            actorId: SteeringAuthorId.make("unknown"),
            role: "owner",
          },
          ownerSession,
        ),
      );
      assert.strictEqual(unregistered.reason, "not_found");
      const setRes = yield* rpc.setProjectRole(
        {
          projectId: projectAlpha,
          actorId: alice,
          displayName: TrimmedNonEmptyString.make("Alice PM"),
          role: "pm",
        },
        ownerSession,
      );
      assert.strictEqual(setRes.member.actorId, alice);
      assert.strictEqual(setRes.member.displayName, "PM Alice");
      assert.deepStrictEqual(setRes.member.roles, ["pm"]);

      // 3. listProjectMembers: Alice can list project-alpha members, but NOT project-beta!
      const alphaMembers = yield* rpc.listProjectMembers({ projectId: projectAlpha }, aliceSession);
      assert.strictEqual(alphaMembers.members.length, 2);

      const crossListErr = yield* rpc
        .listProjectMembers({ projectId: projectBeta }, aliceSession)
        .pipe(Effect.flip);
      assert.strictEqual(crossListErr.reason, "not_permitted");

      // 4. revokeProjectRole: PM Alice cannot revoke roles; Owner Alpha can.
      const aliceRevokeErr = yield* rpc
        .revokeProjectRole(
          {
            projectId: projectAlpha,
            actorId: ownerAlpha,
            role: "owner",
          },
          aliceSession,
        )
        .pipe(Effect.flip);
      assert.strictEqual(aliceRevokeErr.reason, "owner_required");

      const revokeRes = yield* rpc.revokeProjectRole(
        {
          projectId: projectAlpha,
          actorId: alice,
          role: "pm",
        },
        ownerSession,
      );
      assert.isTrue(revokeRes.revoked);
      assert.deepStrictEqual(revokeRes.remainingRoles, []);

      // After revocation, Alice can no longer list project-alpha members.
      const afterRevokeErr = yield* rpc
        .listProjectMembers({ projectId: projectAlpha }, aliceSession)
        .pipe(Effect.flip);
      assert.strictEqual(afterRevokeErr.reason, "not_permitted");
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "lets a global operator onboard an individual session without granting access to sibling sessions",
  () =>
    Effect.gen(function* () {
      yield* runRolesMigrations();
      const store = yield* ProjectRoleStore.ProjectRoleStore;
      const rpc = yield* RolesRpc.RolesRpc;
      yield* store.bootstrapInitialOwner({ subject: "initial-admin" });
      const admin = { subject: "initial-admin", scopes: [AuthOrchestrationOperateScope] };
      const projectId = ProjectId.make("alpha");
      const input = {
        projectId,
        actorId: SteeringAuthorId.make("session:alice"),
        role: "developer",
      } as const;
      const alice = {
        subject: "one-time-token",
        sessionId: "alice",
        scopes: [AuthOrchestrationOperateScope],
      };
      const sibling = { ...alice, sessionId: "other" };
      yield* rpc.setProjectRole(input, admin);
      assert.deepStrictEqual((yield* rpc.whoami({}, alice)).principal.rolesByProject[projectId], [
        "developer",
      ]);
      assert.strictEqual((yield* Effect.flip(rpc.whoami({}, sibling))).reason, "not_found");
      yield* rpc.revokeProjectRole(input, admin);
      assert.strictEqual(
        (yield* Effect.flip(rpc.listProjectMembers({ projectId }, alice))).reason,
        "not_permitted",
      );
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "lets the session opened from the server's own startup link claim first ownership once, bound to that session",
  () => {
    const link = (id: string, subject: string) => ({ id, subject }) as unknown as AuthPairingLink;
    // B is another unopened first-owner link; C is an ordinary device link.
    const active = [link("B", "administrative-bootstrap"), link("C", "one-time-token")];
    const revoked: string[] = [];
    // Two browsers used the startup link; the desktop app, the CLI and a paired phone did not.
    const sessions = [
      ["sess-admin", "administrative-bootstrap"],
      ["sess-two", "administrative-bootstrap"],
      ["sess-desktop", "desktop-bootstrap"],
      ["sess-cli", "cli"],
      ["sess-paired", "one-time-token"],
    ].map(([sessionId, subject]) => ({ sessionId, subject }) as unknown as AuthClientSession);
    const signedOut: Array<[string, string | undefined]> = [];
    const auth = Layer.mock(EnvironmentAuth, {
      listPairingLinks: (input) =>
        Effect.succeed(
          active.filter((entry) => !(input?.excludeSubjects ?? []).includes(entry.subject)),
        ),
      revokePairingLink: (id) => Effect.sync(() => revoked.push(id) > 0),
      listSessions: () => Effect.succeed(sessions),
      revokeSession: (id, reason) => Effect.sync(() => signedOut.push([id, reason]) > 0),
    });
    return Effect.gen(function* () {
      yield* runRolesMigrations();
      const rpc = yield* RolesRpc.RolesRpc;
      const projectId = ProjectId.make("first-project");
      const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
      const admin = {
        subject: "administrative-bootstrap",
        sessionId: AuthSessionId.make("sess-admin"),
        scopes,
      };
      const otherAdmin = {
        subject: "administrative-bootstrap",
        sessionId: AuthSessionId.make("sess-two"),
        scopes,
      };
      const paired = {
        subject: "one-time-token",
        sessionId: AuthSessionId.make("sess-paired"),
        scopes,
      };
      const claim = {
        projectId,
        actorId: SteeringAuthorId.make("owner"),
        role: "owner",
        becomeOwner: true,
      } as const;

      const guest = yield* Effect.flip(rpc.whoami({}, paired));
      assert.isTrue(guest.initialOwnerRequired);
      assert.isUndefined(guest.initialOwnerClaim);
      assert.isTrue(guest.initialOwnerPairable);
      assert.isUndefined(guest.initialOwnerSetup);
      const named = yield* Effect.flip(rpc.whoami({}, paired)).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({
            T3CODE_FACTORY: "true",
            T3CODE_FACTORY_INITIAL_OWNER_SUBJECT: "owner@example.test",
          }),
        ),
      );
      assert.isUndefined(named.initialOwnerPairable);
      assert.strictEqual(named.initialOwnerSetup, "initial_owner");
      const offered = yield* Effect.flip(rpc.whoami({}, admin));
      assert.isTrue(offered.initialOwnerRequired);
      assert.isTrue(offered.initialOwnerClaim);

      yield* Effect.flip(rpc.setProjectRole(claim, paired));
      yield* Effect.flip(
        rpc.setProjectRole(claim, { ...admin, scopes: [AuthOrchestrationReadScope] }),
      );
      assert.deepStrictEqual(revoked, []);
      assert.deepStrictEqual(signedOut, []);
      // Without a known claimer, nobody is signed out: it could be the new owner's own session.
      const { sessionId: _, ...anonymous } = admin;
      yield* Effect.flip(rpc.setProjectRole(claim, anonymous));
      assert.deepStrictEqual(signedOut, []);
      const { member } = yield* rpc.setProjectRole(claim, admin);
      assert.deepStrictEqual(member.roles, ["owner"]);
      assert.deepStrictEqual(revoked, ["B"]);
      // Only the other startup-link browser is signed out: the claimer, desktop app and CLI stay.
      assert.deepStrictEqual(signedOut, [["sess-two", "first_owner_claimed"]]);

      const { principal } = yield* rpc.whoami({}, admin);
      assert.isTrue(principal.globalOperator);
      assert.deepStrictEqual(principal.rolesByProject[projectId], ["owner"]);
      const second = yield* Effect.flip(rpc.whoami({}, otherAdmin));
      assert.isUndefined(second.initialOwnerRequired);
      assert.isUndefined(second.initialOwnerClaim);
      yield* Effect.flip(
        rpc.setProjectRole({ ...claim, actorId: SteeringAuthorId.make("late") }, otherAdmin),
      );
      const sql = yield* SqlClient.SqlClient;
      const subjects = yield* sql<{
        subject: string;
      }>`SELECT subject FROM factory_project_principals`;
      assert.deepStrictEqual(subjects, [{ subject: "session:sess-admin" }]);

      const later = { ...claim, projectId: ProjectId.make("later-project") };
      const offer = rpc.listProjectMembers(
        { projectId: later.projectId, readinessFor: claim.actorId },
        admin,
      );
      assert.isTrue((yield* offer).canBecomeOwner);
      yield* Effect.flip(rpc.setProjectRole(later, otherAdmin));
      assert.deepStrictEqual((yield* rpc.setProjectRole(later, admin)).member.roles, ["owner"]);
      assert.notOk((yield* offer).canBecomeOwner);
    }).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ T3CODE_FACTORY: "true" }),
      ),
      Effect.provide(makeTestLayer(undefined, undefined, undefined, auth)),
    );
  },
);

it.effect(
  "shows the claim and the refusal when the configured first owner names a shared sign-in",
  () =>
    Effect.gen(function* () {
      const rpc = yield* RolesRpc.RolesRpc;
      const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
      const admin = {
        subject: "administrative-bootstrap",
        sessionId: AuthSessionId.make("sess-admin"),
        scopes,
      };
      const refused = yield* Effect.flip(rpc.whoami({}, admin));
      assert.isTrue(refused.initialOwnerRequired);
      assert.isTrue(refused.initialOwnerClaim);
      assert.isTrue(refused.initialOwnerRefused);
      assert.include(refused.message, "session:<sessionId>");
    }).pipe(Effect.provide(makeTestLayer(undefined, { subject: "administrative-bootstrap" }))),
);

it.effect("changes a member's role in one step and removes a member in one call", () =>
  Effect.gen(function* () {
    yield* runRolesMigrations();
    const store = yield* ProjectRoleStore.ProjectRoleStore;
    const sql = yield* SqlClient.SqlClient;
    const rpc = yield* RolesRpc.RolesRpc;
    const projectId = ProjectId.make("alpha");
    const owner = SteeringAuthorId.make("owner");
    const actorId = SteeringAuthorId.make("colleague");
    const session = { subject: owner, scopes: [AuthOrchestrationOperateScope] };
    for (const id of [owner, actorId])
      yield* store.registerPrincipal({ actorId: id, subject: id, displayName: id });
    yield* store.setRole({ actorId: owner, projectId, role: "owner" });
    yield* store.setRole({ actorId, projectId, role: "developer" });
    const roles = (id: SteeringAuthorId) =>
      rpc
        .listProjectMembers({ projectId }, session)
        .pipe(Effect.map(({ members }) => members.find((m) => m.actorId === id)));
    const change = (id: SteeringAuthorId, role: string, expectedRoles?: string[]) =>
      rpc.setProjectRole(
        decodeGrant({
          actorId: id,
          projectId,
          role,
          replaceRoles: true,
          ...(expectedRoles ? { expectedRoles } : {}),
        }),
        session,
      );
    const reason = <A, E extends { readonly reason: string }>(effect: Effect.Effect<A, E>) =>
      Effect.flip(effect).pipe(Effect.map((error) => error.reason));

    assert.strictEqual(yield* reason(change(actorId, "pm")), "invalid_input");
    assert.strictEqual(yield* reason(change(actorId, "pm", ["pm"])), "invalid_input");
    assert.deepStrictEqual((yield* roles(actorId))?.roles, ["developer"]);
    assert.deepStrictEqual((yield* change(actorId, "pm", ["developer"])).member.roles, ["pm"]);
    assert.strictEqual(yield* reason(change(owner, "pm", ["owner"])), "not_permitted");
    assert.deepStrictEqual((yield* roles(owner))?.roles, ["owner"]);

    // A guest keeps their end date in the new role and cannot become a time-limited owner.
    yield* sql`UPDATE factory_project_memberships SET expires_at_ms=${4_000_000_000_000}
      WHERE actor_id=${actorId}`;
    const guest = (yield* change(actorId, "developer", ["pm"])).member;
    assert.deepStrictEqual(guest.roles, ["developer"]);
    assert.deepStrictEqual(guest.expiresAtMsByRole, { developer: 4_000_000_000_000 });
    assert.strictEqual(yield* reason(change(actorId, "owner", ["developer"])), "invalid_input");

    const remove = (id: SteeringAuthorId, expectedRoles: string[]) =>
      rpc.revokeProjectRole(decodeRemoval({ actorId: id, projectId, expectedRoles }), session);
    yield* store.setRole({ actorId: SteeringAuthorId.make("second"), projectId, role: "owner" });
    assert.strictEqual(yield* reason(remove(owner, ["owner"])), "not_permitted");
    assert.deepStrictEqual(yield* remove(actorId, ["developer"]), {
      revoked: true,
      remainingRoles: [],
    });
    assert.isUndefined(yield* roles(actorId));
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "tells a session with no owner path whether this server runs inside the desktop app",
  () => {
    const paired = {
      subject: "one-time-token",
      sessionId: "sess-paired",
      scopes: [AuthOrchestrationOperateScope],
    };
    const desktop = Layer.effect(
      ServerConfig,
      Effect.gen(function* () {
        return { ...(yield* ServerConfig), mode: "desktop" as const };
      }),
    ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-roles-desktop-" })));
    const whoami = Effect.gen(function* () {
      yield* runRolesMigrations();
      return yield* Effect.flip((yield* RolesRpc.RolesRpc).whoami({}, paired));
    });
    return Effect.gen(function* () {
      const web = yield* whoami.pipe(Effect.provide(makeTestLayer()));
      assert.isTrue(web.initialOwnerRequired);
      assert.isUndefined(web.initialOwnerOnDesktopHost);
      const onDesktop = yield* whoami.pipe(
        Effect.provide(makeTestLayer().pipe(Layer.provideMerge(desktop))),
      );
      assert.isTrue(onDesktop.initialOwnerRequired);
      assert.isTrue(onDesktop.initialOwnerOnDesktopHost);
      assert.isUndefined(onDesktop.initialOwnerClaim);
    }).pipe(Effect.provide(NodeServices.layer));
  },
);

it.effect(
  "reports checking while the default provider's first check is pending, never ready",
  () => {
    const provider = (instanceId: string, driver = "codex"): ServerProvider => ({
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: false,
      status: "warning",
      auth: { status: "unknown" },
      checkedAt: "1970-01-01T00:00:00.000Z",
      version: null,
      models: [{ slug: "gpt-5-codex", name: "Codex", isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
    });
    const pending = provider("codex_pending");
    const ready: ServerProvider = {
      ...provider("codex_ready"),
      installed: true,
      status: "ready",
      auth: { status: "authenticated" },
      version: "1.0.0",
    };
    const otherFamily = provider("claude_pending", "claudeAgent");
    let providers: ServerProvider[] = [pending];
    let awaiting: ProviderInstanceId[] = [pending.instanceId];
    return Effect.gen(function* () {
      yield* runRolesMigrations();
      const store = yield* ProjectRoleStore.ProjectRoleStore;
      const rpc = yield* RolesRpc.RolesRpc;
      const actorId = SteeringAuthorId.make("operator");
      const projectId = ProjectId.make("alpha");
      const session = { subject: "operator", scopes: [AuthOrchestrationOperateScope] };
      yield* store.registerPrincipal({
        actorId,
        subject: session.subject,
        displayName: "Operator",
      });
      yield* store.setRole({ actorId, projectId, role: "pm" });
      const inspect = (pins?: string) =>
        rpc.listProjectMembers({ projectId, readinessFor: actorId }, session).pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({
              T3CODE_FACTORY_DEFAULT_PROVIDER: "codex",
              T3CODE_FACTORY_DEFAULT_MODEL: "gpt-5-codex",
              ...(pins === undefined ? {} : { T3CODE_FACTORY_MEMBER_PROVIDERS: pins }),
            }),
          ),
          Effect.map((result) => result.readiness?.defaultProvider),
        );
      const pin = (instanceId: ProviderInstanceId) =>
        JSON.stringify([{ projectId, actorId, providerFamily: "codex", instanceId }]);
      assert.strictEqual(yield* inspect(), "checking");
      assert.strictEqual(yield* inspect(pin(pending.instanceId)), "checking");
      providers = [pending, ready];
      assert.strictEqual(yield* inspect(), "configured");
      providers = [otherFamily];
      awaiting = [otherFamily.instanceId];
      assert.strictEqual(yield* inspect(), "unsupported");
      providers = [pending];
      awaiting = [];
      assert.strictEqual(yield* inspect(), "unsupported");
    }).pipe(
      Effect.provide(
        makeTestLayer(
          () => providers,
          undefined,
          () => awaiting,
        ),
      ),
    );
  },
);

it.effect(
  "shares simultaneous Board phone checks, expires results and checks changed devices immediately",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      let calls = 0;
      const check = yield* makeBoardPhoneCheck.pipe(
        Effect.provideService(PhoneCheck, () =>
          Effect.gen(function* () {
            calls++;
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(resume);
            return calls === 1 ? ("adb" as const) : null;
          }),
        ),
      );
      const input = (emulatorSerial: string) =>
        phoneInput({
          schemaVersion: 1,
          presetId: "fixture",
          platform: "android",
          buildCommand: "node build.mjs",
          packageName: "com.example.app",
          appLinkSchemes: [],
          emulatorSerial,
          accountProvider: { mode: "none" },
          login: { mode: "none" },
        });
      const request = () => check(input("emulator-5554"));
      const first = yield* Effect.forkChild(request());
      yield* Deferred.await(started);
      const second = yield* Effect.forkChild(request(), { startImmediately: true });
      assert.strictEqual(calls, 1);
      yield* Deferred.succeed(resume, undefined);
      assert.strictEqual(yield* Fiber.join(first), "adb");
      assert.strictEqual(yield* Fiber.join(second), "adb");
      assert.strictEqual(yield* request(), "adb");
      assert.isNull(yield* check(input("emulator-5556")));
      assert.strictEqual(calls, 2);
      yield* TestClock.adjust("6 seconds");
      assert.isNull(yield* request());
      assert.strictEqual(calls, 3);
    }),
);
