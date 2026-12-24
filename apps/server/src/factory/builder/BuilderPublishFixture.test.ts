// oxlint-disable-next-line effecttsgo/node-builtin-import -- reads the fixture listener's bound address.
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../../config.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as McpToolAccessTestkit from "../../mcp/McpToolAccess.testkit.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as FactoryPublishFixture from "../steering/FactoryPublishFixture.ts";
import * as FactoryPublishFixtureTools from "../steering/FactoryPublishFixtureTools.ts";
import {
  BUILDER_MCP_TOOLS,
  BUILDER_PUBLISH_FIXTURE_TOOL,
  builderAllowedMcpTools,
} from "./BuilderIsolation.ts";

// Fable 2026-12-07 21:56 and 21:58 UTC: a builder gets Steering's publish fixture tool only while
// the fixture is on, by the same switch that registers it.

const withSettings = (settings: Record<string, unknown>) =>
  Layer.succeed(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(settings));

it("names the fixture's own tool and adds only it to the default list", () => {
  expect(Object.keys(FactoryPublishFixtureTools.PublishFixtureToolkit.tools)).toEqual([
    BUILDER_PUBLISH_FIXTURE_TOOL,
  ]);
  expect(builderAllowedMcpTools(false)).toBe(BUILDER_MCP_TOOLS);
  expect(BUILDER_MCP_TOOLS.has(BUILDER_PUBLISH_FIXTURE_TOOL)).toBe(false);
  expect([...builderAllowedMcpTools(true)].sort()).toEqual(
    [...BUILDER_MCP_TOOLS, BUILDER_PUBLISH_FIXTURE_TOOL].sort(),
  );
});

// Loopback by construction: the host is not configurable, and making it so reopens D9 Condition 3.
// The socket's bound address is read, not only the URL the fixture reports (Sol S1).
it.effect("the fixture's target listens on loopback only", () =>
  Effect.gen(function* () {
    const listen = vi.spyOn(NodeHttp.Server.prototype, "listen");
    yield* Effect.addFinalizer(() => Effect.sync(() => listen.mockRestore()));
    // Read while the target runs: its scope closes the socket.
    const bound = yield* Effect.gen(function* () {
      const target = yield* FactoryPublishFixture.FixturePublishTarget;
      const servers = listen.mock.contexts as ReadonlyArray<NodeHttp.Server>;
      expect(servers).toHaveLength(1);
      return { address: servers[0]!.address(), port: Number(new URL(target.url).port) };
    }).pipe(
      Effect.provide(FactoryPublishFixture.layerTarget.pipe(Layer.provide(withSettings({})))),
    );
    expect(bound.address).toMatchObject({ address: "127.0.0.1", port: bound.port });
  }).pipe(Effect.scoped),
);

const ON = { T3CODE_FACTORY: true, T3CODE_FACTORY_PUBLISH_FIXTURE: true };
const OFF: ReadonlyArray<Record<string, unknown>> = [
  {},
  { T3CODE_FACTORY_PUBLISH_FIXTURE: true },
  // The fixture switch unset, whatever else is set.
  {
    T3CODE_FACTORY: true,
    T3CODE_FACTORY_PUBLISH_FIXTURE_PORT: 0,
    T3CODE_FACTORY_PUBLISH_FIXTURE_TOKEN: "fixture-made-up-token",
  },
];

/** T3's MCP server with the fixture registered as the server registers it, and one builder. */
const builderSession = (
  settings: Record<string, unknown>,
  options: { readonly tools?: ReadonlySet<string> } = {},
) =>
  Effect.gen(function* () {
    const published: Array<{ readonly threadId: string; readonly title: string }> = [];
    // As ProviderSessionManager issues a builder's credential.
    const tools =
      options.tools ??
      builderAllowedMcpTools(
        yield* FactoryPublishFixture.enabled.pipe(Effect.provide(withSettings(settings))),
      );
    const scope: McpInvocationContext.McpThreadInvocationScope = {
      environmentId: EnvironmentId.make("environment-builder-fixture"),
      requestNamespace: "builder",
      thread: {
        threadId: ThreadId.make("thread-builder"),
        providerSessionId: "builder",
        // As the test kit's live thread runs it.
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration", "worktree"]),
      issuedAt: 1,
      tools,
    };
    const serverLayer = McpHttpServer.layerMcpTransport(
      Layer.mergeAll(
        FactoryPublishFixtureTools.whenEnabled(
          McpHttpServer.toolkitRegistration(
            FactoryPublishFixtureTools.PublishFixtureToolkit,
            FactoryPublishFixtureTools.handlers,
          ),
        ).pipe(Layer.provide(withSettings(settings))),
        McpHttpServer.layerToolSearch,
        McpHttpServer.layerToolAllowlist,
      ),
    ).pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
      // Steering's gates live behind `publish`; this one answers as a held step does.
      Layer.provide(
        Layer.mock(FactoryPublishFixture.FactoryPublishFixture)({
          publish: (input) =>
            Effect.sync(() => {
              published.push({ threadId: input.threadId, title: input.title });
              return {
                _tag: "Refused",
                effectKey: "fixture-effect" as never,
                reason: "hold_active",
              } as FactoryPublishFixture.PublishOutcome;
            }),
        }),
      ),
      Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-builder-fixture-test-" })),
      Layer.provide(
        Layer.mock(McpSessionRegistry.McpSessionRegistry)({
          resolve: (token) => Effect.succeed(token === "builder" ? scope : undefined),
        }),
      ),
    );
    yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
      Layer.build,
    );
    const http = yield* HttpClient.HttpClient;
    const headers = {
      accept: "application/json, text/event-stream",
      authorization: "Bearer builder",
    };
    const initialize = yield* http.post("/mcp", {
      headers,
      body: HttpBody.text(
        `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
        "application/json",
      ),
    });
    const rpc = (method: string, params: object) =>
      http
        .post("/mcp", {
          headers: {
            ...headers,
            "mcp-session-id": initialize.headers["mcp-session-id"]!,
            "mcp-protocol-version": "2025-06-18",
          },
          body: HttpBody.text(
            JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
            "application/json",
          ),
        })
        .pipe(
          Effect.flatMap((response) => response.text),
          Effect.map(
            (text) =>
              text
                .split("\n")
                .filter((line) => line.startsWith("data: ") || line.startsWith("{"))
                .map((line) => JSON.parse(line.replace(/^data: /u, "")) as { id?: number })
                .find((message) => message.id === 2) as {
                readonly result?: {
                  readonly tools?: ReadonlyArray<{ readonly name: string }>;
                  readonly structuredContent?: unknown;
                };
                readonly error?: { readonly message: string };
              },
          ),
        );
    const call = (name: string, args: object) => rpc("tools/call", { name, arguments: args });
    return {
      published,
      listed: rpc("tools/list", {}).pipe(
        Effect.map((reply) => (reply.result?.tools ?? []).map((tool) => tool.name)),
      ),
      call,
      // A refusal with the name the builder sent taken out, to compare with a missing tool's.
      refusal: (name: string, viaToolCall: boolean) =>
        (viaToolCall ? call("tool_call", { name, arguments: {} }) : call(name, {})).pipe(
          Effect.map((reply) => JSON.stringify(reply).replaceAll(name, "<name>")),
        ),
    };
  });

const args = { title: "Synthetic", body: "Synthetic body." };

it.effect.each(OFF)("withholds the fixture's tool from a builder while it is off: %o", (settings) =>
  Effect.scoped(
    Effect.gen(function* () {
      const builder = yield* builderSession(settings);
      expect(yield* builder.listed).not.toContain(BUILDER_PUBLISH_FIXTURE_TOOL);
      for (const viaToolCall of [false, true]) {
        expect(yield* builder.refusal(BUILDER_PUBLISH_FIXTURE_TOOL, viaToolCall)).toEqual(
          yield* builder.refusal("no_such_tool", viaToolCall),
        );
      }
      expect(
        (yield* builder.call("tool_search", { query: "publish" })).result?.structuredContent,
      ).toEqual({
        tools: [],
      });
      expect(builder.published).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("withholds the registered fixture's tool from a credential without it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const builder = yield* builderSession(ON, { tools: builderAllowedMcpTools(false) });
      expect(yield* builder.listed).not.toContain(BUILDER_PUBLISH_FIXTURE_TOOL);
      expect(
        (yield* builder.call("tool_search", { query: "publish" })).result?.structuredContent,
      ).toEqual({
        tools: [],
      });
      for (const viaToolCall of [false, true]) {
        expect(yield* builder.refusal(BUILDER_PUBLISH_FIXTURE_TOOL, viaToolCall)).toEqual(
          yield* builder.refusal("no_such_tool", viaToolCall),
        );
      }
      expect(builder.published).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("lets a builder list and call the fixture's tool while it is on, through its gates", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const builder = yield* builderSession(ON);
      expect(yield* builder.listed).toContain(BUILDER_PUBLISH_FIXTURE_TOOL);
      expect(
        (yield* builder.call("tool_search", { query: "publish" })).result?.structuredContent,
      ).toMatchObject({ tools: [expect.objectContaining({ name: BUILDER_PUBLISH_FIXTURE_TOOL })] });
      const direct = yield* builder.call(BUILDER_PUBLISH_FIXTURE_TOOL, args);
      const proxied = yield* builder.call("tool_call", {
        name: BUILDER_PUBLISH_FIXTURE_TOOL,
        arguments: args,
      });
      for (const reply of [direct, proxied]) {
        expect(reply.result?.structuredContent).toMatchObject({ status: "refused" });
      }
      // Both calls went through the fixture, where Steering's claim, hold and binding gates are.
      expect(builder.published).toEqual([
        { threadId: "thread-builder", title: "Synthetic" },
        { threadId: "thread-builder", title: "Synthetic" },
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
