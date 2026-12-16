// oxlint-disable effecttsgo/node-builtin-import -- the fixture repository is made with git.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type FactorySetupState,
  ProjectId,
  ProviderInstanceId,
  SteeringAuthorId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../mcp/McpToolAccess.testkit.ts";
import * as AuthoringAccessGuard from "../authoring/acl/AuthoringAccessGuard.ts";
import { AuthoringAclPort } from "../authoring/acl/AuthoringAclPort.ts";
import { layer as authoringRpcLayer } from "../authoring/acl/AuthoringRpc.ts";
import { DRpcGateway } from "../authoring/AuthoringGateways.ts";
import { layerWith as draftStoreLayerWith } from "../authoring/drafts/DraftStore.ts";
import {
  makeFakeDryRunSandbox,
  makeFakeWorkflowValidator,
} from "../authoring/fakes/FakeAuthoringPorts.ts";
import { runAuthoringMigrations } from "../authoring/registry/AuthoringMigrations.ts";
import { layer as publishControllerLayer } from "../authoring/registry/PublishController.ts";
import { layerWith as trustedActionRegistryLayerWith } from "../authoring/registry/TrustedActionRegistry.ts";
import { layerWith as definitionStoreLayerWith } from "../authoring/registry/WorkflowDefinitionStore.ts";
import { layerWith as promptTemplateStoreLayerWith } from "../authoring/templates/PromptTemplateStore.ts";
import { repositoryManifest } from "../intake/core/RepositorySetup.ts";
import { runInterpreterMigrations } from "../interpreter/InterpreterMigrations.ts";
import { notificationManifest } from "../notifications/WorkflowNotifications.ts";
import { makeFakeProjectRoleStore } from "../fleet/fakes/FakeFleetPorts.ts";
import { PluginHostPort } from "../plugins/host/PluginHostPort.ts";
import { runFactoryPluginMigrations } from "../plugins/host/PluginMigrations.ts";
import * as PluginRegistry from "../plugins/host/PluginRegistry.ts";
import * as PluginRpc from "../plugins/host/PluginRpc.ts";
import { IOS_VERIFIER_MANIFEST } from "../plugins/verifiers/ios/manifest.ts";
import { WEB_VERIFIER_MANIFEST } from "../plugins/verifiers/web/manifest.ts";
import { AuditLogPort } from "../ops/audit/AuditLogPort.ts";
import * as AuditLogStore from "../ops/audit/AuditLogStore.ts";
import { runComplianceMigrations } from "../ops/audit/ComplianceMigrations.ts";
import { FactoryOwnerCaller, type FactorySetupGrant } from "../roles/FactoryOwnerCaller.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import { B2RpcGateway } from "../verification/VerificationGateways.ts";
import { projectVerifierSecretVariable } from "../verification/verifierSecrets.ts";
import * as FactorySetupTools from "./FactorySetupTools.ts";

const PROJECT = ProjectId.make("project-shop");
const fullAccess = {
  sessionId: "session-1",
  label: "anduril factory",
  access: "full-access",
} as const;
type Caller = Pick<McpInvocationContext.McpInvocationScope, "thread" | "client">;
const operator: Caller = { thread: undefined, client: { ...fullAccess, localOperator: true } };
const OPERATOR_ACTOR = "operator:anduril factory";

const PRESET: Record<string, Schema.Json> = {
  schemaVersion: 1,
  platform: "web",
  presetId: "web",
  buildCommand: "npm run build",
  previewCommand: "vite preview --host 127.0.0.1 --port 4173 --strictPort",
  targetUrl: "http://127.0.0.1:4173/",
  accountProvider: { mode: "none" },
  login: { mode: "none" },
};

/** A checkout with one commit and no origin, inside a folder that also holds its worktrees. */
const makeCheckout = () => {
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "setup-")));
  const repo = NodePath.join(root, "shop");
  NodeFS.mkdirSync(repo);
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git(
    "-c",
    "user.name=Dev",
    "-c",
    "user.email=dev@example.com",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "init",
  );
  return { root, repo };
};

const makeLayer = (repo: string, caller: Caller, options: { readonly ios?: boolean } = {}) => {
  const roles = makeFakeProjectRoleStore();
  let clock = 1_700_000_000_000;
  const now = () => (clock += 1_000);
  const sql = NodeSqliteClient.layer({ filename: ":memory:" });
  const rolesLayer = Layer.succeed(ProjectRolePort, roles.service);
  const plugins = PluginRpc.layer.pipe(
    Layer.provideMerge(PluginRegistry.layer),
    Layer.provideMerge(SteeringIdentity.layer),
    Layer.provideMerge(rolesLayer),
    Layer.provideMerge(
      Layer.effectDiscard(
        Effect.gen(function* () {
          yield* runFactoryPluginMigrations();
          yield* runAuthoringMigrations();
          yield* runComplianceMigrations();
          yield* runInterpreterMigrations();
          yield* runFactorySteeringMigrations();
          const db = yield* SqlClient.SqlClient;
          yield* db`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT, deleted_at TEXT)`;
          yield* db`INSERT INTO projection_projects VALUES (${PROJECT}, ${repo}, NULL)`;
          const host = yield* PluginHostPort;
          yield* host.registerPlugin(repositoryManifest);
          yield* host.registerPlugin(WEB_VERIFIER_MANIFEST);
          if (options.ios) yield* host.registerPlugin(IOS_VERIFIER_MANIFEST);
          yield* host.registerPlugin(notificationManifest);
        }),
      ).pipe(Layer.provide(PluginRegistry.layer)),
    ),
  );
  const b2 = Layer.effect(
    B2RpcGateway,
    Effect.map(PluginRpc.PluginRpc, (rpc) =>
      B2RpcGateway.of({
        listPlugins: rpc.listPlugins,
        bindPluginProject: rpc.bindPluginProject,
      } as unknown as B2RpcGateway["Service"]),
    ),
  );
  const stores = promptTemplateStoreLayerWith({ now }).pipe(
    Layer.provideMerge(trustedActionRegistryLayerWith({ now })),
    Layer.provideMerge(definitionStoreLayerWith({ now })),
    Layer.provideMerge(draftStoreLayerWith({ now })),
  );
  const authoring = authoringRpcLayer.pipe(
    Layer.provideMerge(publishControllerLayer),
    Layer.provideMerge(
      Layer.mergeAll(
        stores,
        AuthoringAccessGuard.layer,
        makeFakeWorkflowValidator().layer,
        makeFakeDryRunSandbox({ now }).layer,
      ),
    ),
  );
  return McpToolAccess.HandlersLayer.layer(FactorySetupTools.handlers).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        McpToolAccessTestkit.liveThreadsLayer,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("environment:setup"),
          requestNamespace: "client:setup",
          ...caller,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        b2,
        authoring,
      ),
    ),
    Layer.provideMerge(plugins),
    Layer.provideMerge(AuditLogStore.layer),
    Layer.provideMerge(rolesLayer),
    Layer.provideMerge(sql),
  );
};

const call = (input: { readonly [key: string]: Schema.Json }) =>
  Effect.gen(function* () {
    const toolkit = yield* FactorySetupTools.FactorySetupToolkit;
    return yield* toolkit.handle("factory_setup", input as never).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map(
        (parts) => parts.at(-1)?.result as FactorySetupState & { code?: string; message?: string },
      ),
    );
  });

it.live(
  "the owner's CLI binds the repository, adds and updates a verifier and publishes the recommended workflow, each in the audit log",
  () => {
    const { root, repo } = makeCheckout();
    return Effect.gen(function* () {
      const fresh = yield* call({ action: "status", projectId: PROJECT });
      expect(fresh.repository).toMatchObject({
        status: "unbound",
        repoPath: repo,
        baseBranch: "main",
      });
      expect(fresh.verifiers).toEqual([
        {
          platform: "web",
          pluginName: "factory.verifier.web",
          enabled: false,
          preset: null,
          updatedAtMs: null,
          secrets: [],
        },
      ]);
      expect(fresh.workflow).toMatchObject({ activeVersion: null, recommended: false });

      const bound = yield* call({
        action: "bind_repository",
        projectId: PROJECT,
        worktreeRoot: NodePath.join(root, "worktrees"),
      });
      expect(bound.repository.status).toBe("configured");
      expect(bound.change).toContain("base branch main");

      const added = yield* call({ action: "set_verifier", projectId: PROJECT, preset: PRESET });
      expect(added.change).toBe("The web verifier preset was added and is on.");
      const updated = yield* call({
        action: "set_verifier",
        projectId: PROJECT,
        preset: { ...PRESET, buildCommand: "pnpm build" },
        enabled: false,
      });
      expect(updated.change).toBe("The web verifier preset was updated and is off.");
      expect(updated.verifiers[0]).toMatchObject({
        enabled: false,
        preset: { buildCommand: "pnpm build" },
      });

      const published = yield* call({ action: "publish_workflow", projectId: PROJECT });
      expect(published.workflow).toMatchObject({ activeVersion: 1, recommended: true });
      expect(published.change).toMatch(/^Published version 1 of /);
      // Publishing again finds it already done and changes nothing.
      expect((yield* call({ action: "publish_workflow", projectId: PROJECT })).change).toBeNull();

      const audit = yield* (yield* AuditLogPort).query({
        actorId: SteeringAuthorId.make(OPERATOR_ACTOR),
      });
      expect(audit.map((event) => [event.category, event.entityId])).toEqual(
        expect.arrayContaining([
          ["command", `${PROJECT}:factory.workspace.repository`],
          ["command", `${PROJECT}:factory.verifier.web`],
          ["authoring", expect.any(String)],
        ]),
      );
      expect(audit.find((event) => event.summary.includes("buildCommand"))?.summary).toContain(
        '"npm run build" → "pnpm build"',
      );
    }).pipe(
      Effect.provide(makeLayer(repo, operator)),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true }))),
    );
  },
);

const agentTurn: Caller = {
  thread: {
    threadId: ThreadId.make("thread-builder"),
    providerSessionId: "provider-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
};

const refusedCallers: ReadonlyArray<{ readonly who: string; readonly caller: Caller }> = [
  { who: "a full-access agent turn, such as a Factory builder's", caller: agentTurn },
  {
    who: "a full-access client that the CLI did not issue",
    caller: { thread: undefined, client: fullAccess },
  },
  {
    who: "a supervised client",
    caller: {
      thread: undefined,
      client: { sessionId: "session-2", label: "Bot", access: "approval-required" },
    },
  },
];

it.live.each(refusedCallers)("setup refuses $who", ({ caller }) => {
  const { root, repo } = makeCheckout();
  return Effect.gen(function* () {
    for (const action of ["status", "bind_repository", "publish_workflow"] as const)
      expect(yield* call({ action, projectId: PROJECT })).toMatchObject({
        code: "capability_denied",
      });
    expect(
      yield* call({ action: "set_verifier", projectId: PROJECT, preset: PRESET }),
    ).toMatchObject({ code: "capability_denied" });
    expect((yield* call({ action: "status", projectId: PROJECT })).verifiers).toBeUndefined();
  }).pipe(
    Effect.provide(makeLayer(repo, caller)),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true }))),
  );
});

it.live(
  "each setup grant reaches only its own change, and none removes gates or edits templates",
  () => {
    const { root, repo } = makeCheckout();
    const as = (grant: FactorySetupGrant) =>
      Effect.provideService(FactoryOwnerCaller, {
        actorId: SteeringAuthorId.make(OPERATOR_ACTOR),
        grant,
      });
    return Effect.gen(function* () {
      const rpc = yield* PluginRpc.PluginRpc;
      const acl = yield* AuthoringAclPort;
      const session = { subject: MCP_CLIENT_SUBJECT, scopes: [] };
      const bind = (pluginName: string) =>
        Effect.flip(
          rpc.bindPluginProject(
            {
              projectId: PROJECT,
              pluginName: TrimmedNonEmptyString.make(pluginName),
              expectedUpdatedAtMs: null,
              config: PRESET,
            },
            session,
          ),
        );
      const reasons = [
        yield* bind("factory.workspace.repository").pipe(as("set_verifier")),
        yield* bind("factory.verifier.web").pipe(as("bind_repository")),
        yield* bind("factory.verifier.web").pipe(as("read_setup")),
        yield* bind("factory.verifier.web").pipe(as("publish_recommended_workflow")),
        yield* Effect.flip(
          rpc.setPluginEnabled(
            {
              projectId: PROJECT,
              pluginName: TrimmedNonEmptyString.make("factory.verifier.web"),
              enabled: false,
            },
            session,
          ),
        ).pipe(as("set_verifier")),
      ].map((error) => error.reason);
      expect(reasons).toEqual(Array(5).fill("not_permitted"));
      // Reading setup sees what the Board does, such as whether alerts reach anyone.
      const actions = yield* rpc
        .listPlugins({ projectId: PROJECT, kind: "action" }, session)
        .pipe(as("read_setup"));
      expect(actions.alertChannel).toEqual({ configured: false, undeliveredAlerts: 0 });

      const publisher = yield* acl
        .getCallerEditorAccess(session, PROJECT)
        .pipe(as("publish_recommended_workflow"));
      expect(publisher).toMatchObject({
        canPublishWorkflow: true,
        canRemoveApprovalGate: false,
        canEditPromptTemplates: false,
      });
      for (const grant of [
        "read_setup",
        "bind_repository",
        "set_verifier",
        "publish_recommended_workflow",
      ] as const) {
        const gate = yield* Effect.flip(acl.assertCanRemoveApprovalGate(session, PROJECT)).pipe(
          as(grant),
        );
        expect(gate.reason).toBe("approval_gate_removal_forbidden");
        const templates = yield* Effect.flip(acl.assertCanEditTemplates(session, PROJECT)).pipe(
          as(grant),
        );
        expect(templates.reason).toBe("authoring_forbidden");
      }
      const publish = yield* Effect.flip(acl.assertCanPublish(session, PROJECT)).pipe(
        as("set_verifier"),
      );
      expect(publish.reason).toBe("authoring_forbidden");

      // Without the tool's grant, an MCP session alone reaches neither RPC.
      expect((yield* bind("factory.verifier.web")).reason).toBe("not_permitted");
      const authoring = yield* DRpcGateway;
      const denied = yield* Effect.flip(authoring.listDefinitions({ projectId: PROJECT }, session));
      expect(denied.reason).toBe("authoring_forbidden");
    }).pipe(
      Effect.provide(makeLayer(repo, operator)),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true }))),
    );
  },
);

const OTHER_PROJECT = ProjectId.make("project-other");
const IOS_PRESET: Record<string, Schema.Json> = {
  schemaVersion: 1,
  platform: "ios",
  presetId: "ios",
  bundleId: "dev.example.items",
  appLinkSchemes: ["items"],
  accountProvider: { mode: "none" },
  login: { mode: "none" },
};
const NAME = "SIGN_IN_PASSWORD";
/** Stands in for a secret value; it must never appear in anything setup returns or records. */
const BOUND_VALUE = ["fixture", "value", "never", "printed"].join("-");
const iosSecret = (state: FactorySetupState) =>
  state.verifiers
    .find((verifier) => verifier.platform === "ios")
    ?.secrets.find((secret) => secret.name === NAME);

it.live(
  "the owner binds a declared verifier secret to the project's own variable, sees whether the server has it, and unbinds it, never seeing the value",
  () => {
    const { root, repo } = makeCheckout();
    const variable = projectVerifierSecretVariable(PROJECT, NAME);
    return Effect.gen(function* () {
      yield* call({ action: "set_verifier", projectId: PROJECT, preset: IOS_PRESET });
      const before = yield* call({ action: "status", projectId: PROJECT });
      expect(iosSecret(before)).toEqual({
        pluginName: "factory.verifier.ios",
        name: NAME,
        variable,
        boundVariable: null,
        present: false,
      });

      const bind = { action: "bind_secret", projectId: PROJECT, platform: "ios", name: NAME };
      const bound = yield* call(bind);
      expect(bound.change).toBe(
        `${NAME} is bound to ${variable}. Set that variable in the server's environment and restart the server.`,
      );
      expect(iosSecret(bound)).toMatchObject({ boundVariable: variable, present: false });
      // Binding a secret leaves the preset exactly as it was saved.
      expect(bound.verifiers.find((v) => v.platform === "ios")).toMatchObject({
        enabled: true,
        preset: IOS_PRESET,
      });

      // oxlint-disable-next-line effecttsgo/process-env-in-effect -- the server reads bound variables from its own environment.
      process.env[variable] = BOUND_VALUE;
      const present = yield* call(bind);
      expect(present.change).toBe(`${NAME} is bound to ${variable}, which the running server has.`);
      expect(iosSecret(present)?.present).toBe(true);

      // The Board reads the same status, without the value.
      const rpc = yield* PluginRpc.PluginRpc;
      const board = yield* rpc
        .listPlugins(
          { projectId: PROJECT, kind: "verifier" },
          { subject: MCP_CLIENT_SUBJECT, scopes: [] },
        )
        .pipe(
          Effect.provideService(FactoryOwnerCaller, {
            actorId: SteeringAuthorId.make(OPERATOR_ACTOR),
            grant: "read_setup",
          }),
        );
      expect(board.verifierSecrets).toContainEqual(iosSecret(present));

      const unbound = yield* call({ ...bind, action: "unbind_secret" });
      expect(unbound.change).toBe(`${NAME} is not bound for the ios verifier.`);
      expect(iosSecret(unbound)).toMatchObject({ boundVariable: null, present: false });

      const audit = yield* (yield* AuditLogPort).query({
        actorId: SteeringAuthorId.make(OPERATOR_ACTOR),
      });
      expect(audit.map((event) => event.summary)).toEqual(
        expect.arrayContaining([
          expect.stringContaining(`secret ${NAME} bound to ${variable}`),
          expect.stringContaining(`secret ${NAME} unbound`),
        ]),
      );
      expect(JSON.stringify([before, bound, present, board, unbound, audit])).not.toContain(
        BOUND_VALUE,
      );
    }).pipe(
      Effect.provide(makeLayer(repo, operator, { ios: true })),
      Effect.ensuring(
        Effect.sync(() => {
          // oxlint-disable-next-line effecttsgo/process-env-in-effect -- undoes the variable set above.
          delete process.env[variable];
          NodeFS.rmSync(root, { recursive: true, force: true });
        }),
      ),
    );
  },
);

it.live(
  "binding a secret refuses names the manifest does not declare, and a missing preset",
  () => {
    const { root, repo } = makeCheckout();
    return Effect.gen(function* () {
      const bind = (platform: string, name: string) =>
        call({ action: "bind_secret", projectId: PROJECT, platform, name });
      expect((yield* bind("ios", NAME)).message).toBe(
        "The project has no ios preset yet. Add one before binding its secrets.",
      );
      yield* call({ action: "set_verifier", projectId: PROJECT, preset: IOS_PRESET });
      expect(yield* bind("ios", "DATABASE_URL")).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("The ios verifier does not declare DATABASE_URL."),
      });
      yield* call({ action: "set_verifier", projectId: PROJECT, preset: PRESET });
      expect((yield* bind("web", NAME)).message).toBe("The web verifier declares no secrets.");
      expect((yield* call({ action: "bind_secret", projectId: PROJECT })).message).toBe(
        "This action needs `platform` and `name`.",
      );
    }).pipe(
      Effect.provide(makeLayer(repo, operator, { ios: true })),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true }))),
    );
  },
);

it.live(
  "terminal setup binds a secret only to the project's own variable, and saves a preset or its secrets, never both",
  () => {
    const { root, repo } = makeCheckout();
    const as = (grant: FactorySetupGrant) =>
      Effect.provideService(FactoryOwnerCaller, {
        actorId: SteeringAuthorId.make(OPERATOR_ACTOR),
        grant,
      });
    return Effect.gen(function* () {
      yield* call({ action: "set_verifier", projectId: PROJECT, preset: IOS_PRESET });
      const rpc = yield* PluginRpc.PluginRpc;
      const session = { subject: MCP_CLIENT_SUBJECT, scopes: [] };
      const listed = yield* rpc
        .listPlugins({ projectId: PROJECT, kind: "verifier" }, session)
        .pipe(as("read_setup"));
      const saved = listed.bindings.find((b) => b.pluginName === "factory.verifier.ios");
      const write = (config: Record<string, Schema.Json>, variable: string) =>
        rpc.bindPluginProject(
          {
            projectId: PROJECT,
            pluginName: TrimmedNonEmptyString.make("factory.verifier.ios"),
            enabled: true,
            expectedUpdatedAtMs: saved?.updatedAtMs ?? null,
            config,
            secretBindings: { [NAME]: TrimmedNonEmptyString.make(variable) },
          },
          session,
        );
      const own = projectVerifierSecretVariable(PROJECT, NAME);
      const crossProject = yield* Effect.flip(
        write(IOS_PRESET, projectVerifierSecretVariable(OTHER_PROJECT, NAME)).pipe(
          as("set_verifier_secrets"),
        ),
      );
      expect(crossProject).toMatchObject({
        reason: "not_permitted",
        message: `${NAME} can be bound only to this project's own variable, ${own}.`,
      });
      const presetWithSecrets = yield* Effect.flip(
        write({ ...IOS_PRESET, bundleId: "dev.example.other" }, own).pipe(
          as("set_verifier_secrets"),
        ),
      );
      expect(presetWithSecrets.message).toBe(
        "Changing secret bindings from the terminal keeps the saved preset as it is.",
      );
      const secretsWithPreset = yield* Effect.flip(write(IOS_PRESET, own).pipe(as("set_verifier")));
      expect(secretsWithPreset.message).toContain("keeps its secret bindings");
      for (const grant of [
        "read_setup",
        "bind_repository",
        "publish_recommended_workflow",
      ] as const)
        expect((yield* Effect.flip(write(IOS_PRESET, own).pipe(as(grant)))).reason).toBe(
          "not_permitted",
        );
      const stored = (yield* call({ action: "status", projectId: PROJECT })).verifiers;
      expect(stored.flatMap((v) => v.secrets).every((s) => s.boundVariable === null)).toBe(true);
    }).pipe(
      Effect.provide(makeLayer(repo, operator, { ios: true })),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true }))),
    );
  },
);
