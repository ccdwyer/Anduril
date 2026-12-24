import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as FactoryPublishFixtureTools from "./FactoryPublishFixtureTools.ts";

const ProbeToolkit = Toolkit.make(
  Tool.make("probe", {
    description: "Returns the call id the publish tool would read.",
    success: Schema.Struct({ callId: Schema.String }),
  }),
);

it.effect("§ 7: the publish tool reads each request's own _meta, not the session's", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const token = "fixture-meta-test-token";
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("environment-meta-test"),
        requestNamespace: "provider-session",
        thread: {
          threadId: ThreadId.make("thread-provider"),
          providerSessionId: "provider-session",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const layerServer = McpHttpServer.layerMcpTransport(
        McpHttpServer.toolkitRegistration(
          ProbeToolkit,
          McpToolAccess.toLayer(ProbeToolkit, {
            probe: McpToolAccess.reads(() =>
              Effect.map(FactoryPublishFixtureTools.currentCallId, (callId) => ({
                callId: callId ?? "none",
              })),
            ),
          }),
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (presented) =>
              Effect.succeed(
                presented === token
                  ? (scope as McpInvocationContext.McpThreadInvocationScope)
                  : undefined,
              ),
          }),
        ),
      );
      yield* HttpRouter.serve(layerServer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const http = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
      );
      const accept = { accept: "application/json, text/event-stream" };
      // A session whose initialize carries an id of its own, which no call may read as its own.
      const initialize = yield* http.post("/mcp", {
        headers: accept,
        body: HttpBody.text(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "probe", version: "1.0.0" },
              _meta: { "claudecode/toolUseId": "toolu_initialize" },
            },
          }),
          "application/json",
        ),
      });
      const session = initialize.headers["mcp-session-id"] ?? "";
      expect(session).not.toBe("");
      let id = 1;
      const callWith = (meta: Record<string, unknown> | undefined) =>
        http
          .post("/mcp", {
            headers: {
              ...accept,
              "mcp-session-id": session,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              JSON.stringify({
                jsonrpc: "2.0",
                id: ++id,
                method: "tools/call",
                params: {
                  name: "probe",
                  arguments: {},
                  ...(meta === undefined ? {} : { _meta: meta }),
                },
              }),
              "application/json",
            ),
          })
          .pipe(
            Effect.flatMap((response) => response.json),
            Effect.map(
              (body) =>
                (body as { readonly result: { readonly structuredContent: { callId: string } } })
                  .result.structuredContent.callId,
            ),
          );
      expect(yield* callWith({ "claudecode/toolUseId": "toolu_call" })).toBe("toolu_call");
      expect(
        yield* callWith({
          callId: "exec-call",
          itemId: "ctc_call",
          "x-codex-turn-metadata": { workspaces: { "/Users/x/repo": { head: "abc" } } },
        }),
      ).toBe("exec-call");
      expect(yield* callWith(undefined)).toBe("none");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
