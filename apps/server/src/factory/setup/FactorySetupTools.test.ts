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
import { makeFakeProjectRoleStore } from "../fleet/fakes/FakeFleetPorts.ts";
import { PluginHostPort } from "../plugins/host/PluginHostPort.ts";
import { runFactoryPluginMigrations } from "../plugins/host/PluginMigrations.ts";
import * as PluginRegistry from "../plugins/host/PluginRegistry.ts";
import * as PluginRpc from "../plugins/host/PluginRpc.ts";
import { WEB_VERIFIER_MANIFEST } from "../plugins/verifiers/web/manifest.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import { B2RpcGateway } from "../verification/VerificationGateways.ts";
import * as FactorySetupTools from "./FactorySetupTools.ts";

const PROJECT = ProjectId.make("project-shop");
const fullAccess = {
  sessionId: "session-1",
  label: "anduril factory",
  access: "full-access",
} as const;
const supervised = { sessionId: "session-2", label: "Bot", access: "approval-required" } as const;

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

const makeLayer = (repo: string, client: McpInvocationContext.McpInvocationScope["client"]) => {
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
          const db = yield* SqlClient.SqlClient;
          yield* db`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT, deleted_at TEXT)`;
          yield* db`INSERT INTO projection_projects VALUES (${PROJECT}, ${repo}, NULL)`;
          const host = yield* PluginHostPort;
          yield* host.registerPlugin(repositoryManifest);
          yield* host.registerPlugin(WEB_VERIFIER_MANIFEST);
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
          thread: undefined,
          client,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        b2,
        authoring,
      ),
    ),
    Layer.provideMerge(plugins),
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
      Effect.map((parts) => parts.at(-1)?.result as FactorySetupState & { code?: string }),
    );
  });

it.live(
  "a full-access client binds the repository, adds and updates a verifier and publishes the recommended workflow",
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
    }).pipe(
      Effect.provide(makeLayer(repo, fullAccess)),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true }))),
    );
  },
);

it.live(
  "setup is refused below full access, and the RPCs refuse an MCP session on their own",
  () => {
    const { root, repo } = makeCheckout();
    return Effect.gen(function* () {
      expect(
        yield* call({ action: "set_verifier", projectId: PROJECT, preset: PRESET }),
      ).toMatchObject({
        code: "capability_denied",
      });
      const rpc = yield* PluginRpc.PluginRpc;
      const refused = yield* Effect.flip(
        rpc.bindPluginProject(
          {
            projectId: PROJECT,
            pluginName: TrimmedNonEmptyString.make("factory.verifier.web"),
            expectedUpdatedAtMs: null,
            config: PRESET,
          },
          { subject: MCP_CLIENT_SUBJECT, scopes: [] },
        ),
      );
      expect(refused.reason).toBe("not_permitted");
      const authoring = yield* DRpcGateway;
      const denied = yield* Effect.flip(
        authoring.listDefinitions(
          { projectId: PROJECT },
          { subject: MCP_CLIENT_SUBJECT, scopes: [] },
        ),
      );
      expect(denied.reason).toBe("authoring_forbidden");
    }).pipe(
      Effect.provide(makeLayer(repo, supervised)),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true }))),
    );
  },
);
