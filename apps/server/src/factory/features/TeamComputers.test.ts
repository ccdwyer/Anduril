import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import type { Project } from "@t3tools/contracts/project";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { descriptorOf } from "../../peer/PeerLinks.testkit.ts";
import type { WorkflowAgents } from "../../workflows/WorkflowAgents.ts";
import { createTeamComputers, type ComputerCheckout } from "./TeamComputers.ts";

const here = descriptorOf("mac", "Office Mac");
const projectId = ProjectId.make("dashboard");
const timestamp = "2026-07-01T00:00:00.000Z";
const project: Project = {
  id: projectId,
  title: "Dashboard",
  workspaceRoot: "/work/ui",
  scripts: [],
  defaultModelSelection: null,
  createdAt: timestamp,
  updatedAt: timestamp,
  deletedAt: null,
};
const driver = ProviderDriverKind.make("codex");
const instanceId = defaultInstanceIdForDriver(driver);
const provider: ServerProvider = {
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "1",
  status: "ready",
  checkedAt: timestamp,
  auth: { status: "authenticated" },
  models: [
    {
      slug: "local",
      name: "Local",
      isCustom: false,
      capabilities: createModelCapabilities({ optionDescriptors: [] }),
    },
  ],
  skills: [],
  slashCommands: [],
};
const peer = (
  id: string,
  access: PeerLinkSummary["access"] = "full-access",
  status: PeerLinkSummary["status"] = "reachable",
): PeerLinkSummary => ({
  environmentId: EnvironmentId.make(id),
  label: id,
  urls: [],
  access,
  status,
  linkedAt: DateTime.makeUnsafe(0),
  expiresAt: DateTime.makeUnsafe(43200000),
  lastReachedAt: null,
  lastError: null,
});
const catalog = {
  parentThreadId: null,
  inheritedProviderInstanceId: null,
  inheritedModel: null,
  runtimeMode: "auto-accept-edits",
  interactionMode: "default",
  providers: [
    {
      providerInstanceId: instanceId,
      driverKind: driver,
      displayName: null,
      models: [{ id: "fallback" }, { id: "preferred" }],
      canRunChildTask: true,
      canRunCrossProviderChildTask: true,
      constraints: [],
    },
  ],
  features: {
    appOwnedSubagents: true,
    asyncPolling: true,
    cancellation: true,
    batchThreadCreation: true,
    threadManagement: true,
    incrementalThreadRead: true,
    scheduledTasks: true,
    maxBatchThreads: 20,
  },
};
const decodeAnswer = <S extends Schema.Decoder<unknown>>(schema: S, value: unknown) =>
  Schema.decodeUnknownEffect(schema)(value).pipe(Effect.orDie);

function fixture(disabled?: string) {
  const launched: Parameters<WorkflowAgents["Service"]["start"]>[0][] = [];
  const called = new Set<string>();
  const state = {
    links: [
      peer("linux"),
      peer("windows", "approval-required"),
      peer("broken"),
      peer("observer", "read-only"),
      peer("asleep", "auto", "unreachable"),
    ],
    folder: "api",
    localReady: true,
    readyId: "service",
    unsupported: false,
    pending: false,
    provider,
  };
  const computers = createTeamComputers({
    here: here.environmentId,
    environment: { getDescriptor: Effect.succeed(here) },
    settings: { getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS) },
    projects: {
      getById: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
    },
    identities: { resolve: () => Effect.succeed(null) },
    check: (target) =>
      Effect.succeed(state.localReady && target.workspaceRoot === project.workspaceRoot),
    providers: {
      refresh: () => Effect.sync(() => [state.provider]),
      awaitingFirstCheck: Effect.sync(() => (state.pending ? [instanceId] : [])),
      runtimeModeLimits: () => Effect.succeed([]),
    },
    links: { disabled, list: Effect.sync(() => state.links) },
    client: {
      call: (input) => {
        const id = input.environmentId;
        called.add(id);
        if (input.tool === "orchestrator_capabilities") {
          if (id === "broken")
            return Effect.fail(
              new OrchestratorMcpFailure({ code: "orchestration_error", message: "unavailable" }),
            );
          return decodeAnswer(input.success, catalog);
        }
        assert.strictEqual(input.tool, "t3_project_list");
        assert.strictEqual(input.arguments.checkTeamReadiness, true);
        const rootPath = id === "windows" ? "D:\\work" : "/work";
        const workspaceRoot = rootPath + (id === "windows" ? "\\" : "/") + state.folder;
        const first = input.arguments.cursor === 0;
        const data = first
          ? {
              projects: [
                { ...project, id: "/unexpected/path" },
                { ...project, archivedAt: timestamp },
              ],
              nextCursor: 2,
            }
          : {
              projects: [
                {
                  ...project,
                  id: "service",
                  title: "Service",
                  workspaceRoot,
                  repositoryIdentity: {
                    canonicalKey: "example/org/web",
                    rootPath,
                    locator: {
                      source: "git-remote",
                      remoteName: "origin",
                      remoteUrl: "https://example.org/web",
                    },
                  },
                  defaultModelSelection: { instanceId, model: "preferred" },
                },
              ],
              nextCursor: null,
              ...(state.unsupported
                ? {}
                : {
                    teamAgents: [
                      {
                        projectId: state.readyId,
                        instanceId,
                        model: "preferred",
                        runtimeMode: input.limits.runtimeMode,
                      },
                    ],
                  }),
            };
        return decodeAnswer(input.success, data);
      },
    },
    agents: {
      start: (input) =>
        Effect.sync(() => {
          launched.push(input);
          return { threadId: input.key, turnId: "turn", environment: input.environment };
        }),
      result: () => Effect.succeed({ ending: "completed", reply: "done", detail: "" }),
      interrupt: () => Effect.succeed("stopped"),
    },
  });
  return { state, launched, called, computers };
}

const task = (checkout: ComputerCheckout) => ({
  checkout,
  key: "request/" + checkout.environmentId,
  requestId: "request",
  title: "Feature",
  prompt: "Update this project.",
  allowed: Effect.succeed(true),
});

it.effect(
  "routes isolated agent turns to their own checkouts, preserving defaults and approval ceilings",
  () =>
    Effect.gen(function* () {
      const { computers, launched, called } = fixture();
      const rows = yield* computers.discover(projectId);
      assert.deepStrictEqual(
        rows.map((r) => [r.environmentId, r.repository, r.model?.model, r.ready]),
        [
          ["mac", null, "local", true],
          ["linux", "example/org/web::api", "preferred", true],
          ["windows", "example/org/web::api", "preferred", true],
          ["broken", "example/org/web::api", undefined, false],
        ],
      );
      assert.deepStrictEqual([...called].sort(), ["broken", "linux", "windows"]);
      const turns = yield* Effect.forEach(
        rows.filter((r) => r.ready),
        (row) => computers.start(task(row)),
        { concurrency: 3 },
      );
      assert.deepStrictEqual(
        turns.map((t) => t?.environment),
        [undefined, "linux", "windows"],
      );
      for (const launch of launched) {
        assert.deepStrictEqual(launch.launch?.workspace, { type: "worktree", baseRef: "HEAD" });
        assert.strictEqual(launch.project, launch.environment ? "service" : "dashboard");
        assert.strictEqual(
          launch.launch?.runtimeMode,
          launch.environment === "windows" ? "approval-required" : "auto-accept-edits",
        );
        assert.strictEqual(launch.key, "request/" + (launch.environment ?? "mac"));
      }
      assert.strictEqual((yield* computers.result(turns[1]!)).reply, "done");
      assert.strictEqual(yield* computers.interrupt(turns[2]!), "stopped");
    }),
);

it.effect("won't substitute another project, host or agent after discovery", () =>
  Effect.gen(function* () {
    const { computers, state, launched } = fixture();
    const [own, linux, windows, broken] = yield* computers.discover(projectId);
    state.provider = { ...provider, auth: { status: "unauthenticated" } };
    state.links = [peer("linux"), peer("windows", "read-only"), peer("broken")];
    state.folder = "elsewhere";
    for (const row of [own!, linux!, windows!, broken!])
      assert.isTrue((yield* Effect.flip(computers.start(task(row)))).final);
    assert.lengthOf(launched, 0);
  }),
);

it.effect("asks for permission again after its own checks and starts nothing without it", () =>
  Effect.gen(function* () {
    const { computers, called, launched } = fixture();
    const linux = (yield* computers.discover(projectId)).find((r) => r.environmentId === "linux")!;
    called.clear();
    const allowed = Effect.sync(() => {
      assert.isTrue(called.has("linux"));
      return false;
    });
    assert.isNull(yield* computers.start({ ...task(linux), allowed }));
    assert.lengthOf(launched, 0);
  }),
);

it.effect("respects policy disabling linked computers without hiding this computer", () =>
  Effect.gen(function* () {
    const { computers, called } = fixture("Managed");
    const rows = yield* computers.discover(projectId);
    assert.deepStrictEqual(
      rows.map((r) => r.environmentId),
      ["mac"],
    );
    assert.strictEqual(called.size, 0);
  }),
);

it.effect(
  "fails closed on unknown sign-in, missing checks or a different ready project, including at launch",
  () =>
    Effect.gen(function* () {
      const { computers, state, launched } = fixture();
      const [own, linux] = yield* computers.discover(projectId);
      state.pending = true;
      state.unsupported = true;
      assert.isTrue((yield* computers.discover(projectId)).every((row) => !row.ready));
      state.pending = false;
      state.provider = { ...provider, modelsRetained: true };
      assert.isTrue((yield* computers.discover(projectId)).every((row) => !row.ready));
      state.provider = { ...provider, auth: { status: "unknown" } };
      state.unsupported = false;
      state.readyId = "unrelated";
      assert.isTrue((yield* computers.discover(projectId)).every((row) => !row.ready));
      state.provider = provider;
      state.localReady = false;
      assert.isTrue((yield* Effect.flip(computers.start(task(own!)))).final);
      assert.isTrue((yield* Effect.flip(computers.start(task(linux!)))).final);
      assert.lengthOf(launched, 0);
    }),
);
