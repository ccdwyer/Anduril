import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { PluginHostPort } from "../../b2/ports/PluginHostPort.ts";
import * as SteeringIdentity from "../../steering/SteeringIdentity.ts";
import { runFactoryPluginMigrations } from "./PluginMigrations.ts";
import * as PluginRegistry from "./PluginRegistry.ts";
import * as PluginRpc from "./PluginRpc.ts";

const testLayer = PluginRpc.layer.pipe(
  Layer.provideMerge(PluginRegistry.layer),
  Layer.provideMerge(SteeringIdentity.layer),
  Layer.provideMerge(Layer.effectDiscard(runFactoryPluginMigrations())),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

it.effect(
  "serves listPlugins, bindPluginProject, and setPluginEnabled with operator authorization",
  () =>
    Effect.gen(function* () {
      const host = yield* PluginHostPort;
      const rpc = yield* PluginRpc.PluginRpc;

      const projectId = ProjectId.make("proj:rpc");
      const ownerSession = {
        subject: "user:owner",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      };
      const mcpSession = {
        subject: MCP_CLIENT_SUBJECT,
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      };

      yield* host.registerPlugin({
        name: TrimmedNonEmptyString.make("factory.verifier.web"),
        version: TrimmedNonEmptyString.make("1.0.0"),
        kind: "verifier",
        capabilities: [TrimmedNonEmptyString.make("browser.chromium")],
        secretNames: [],
        configSchema: {},
      });

      const denied = yield* Effect.flip(
        rpc.bindPluginProject(
          {
            projectId,
            pluginName: TrimmedNonEmptyString.make("factory.verifier.web"),
            config: {},
          },
          mcpSession,
        ),
      );
      assert.strictEqual(denied.reason, "not_permitted");

      const bound = yield* rpc.bindPluginProject(
        {
          projectId,
          pluginName: TrimmedNonEmptyString.make("factory.verifier.web"),
          config: { headless: true },
        },
        ownerSession,
      );
      assert.isTrue(bound.binding.enabled);

      const toggled = yield* rpc.setPluginEnabled(
        {
          projectId,
          pluginName: TrimmedNonEmptyString.make("factory.verifier.web"),
          enabled: false,
        },
        ownerSession,
      );
      assert.isFalse(toggled.binding.enabled);

      const listed = yield* rpc.listPlugins({ projectId, kind: "verifier" }, ownerSession);
      assert.strictEqual(listed.plugins.length, 1);
      assert.strictEqual(listed.bindings.length, 1);
      assert.isFalse(listed.bindings[0]?.enabled);
    }).pipe(Effect.provide(testLayer)),
);
