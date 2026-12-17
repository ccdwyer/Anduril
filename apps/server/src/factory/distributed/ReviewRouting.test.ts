import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import {
  AgentTurnTransportPort,
  type AgentTurnDispatchRequest,
} from "../execution/ProviderMeteredDispatcher.ts";
import { makeLiveAgentTurnTransportLayer } from "../execution/ExecutionRuntime.ts";
import { reviewRoutes, routeReviews } from "./ReviewRouting.ts";

const pin = {
  projectId: "alpha",
  workerId: "agent",
  model: "gpt-5.3-codex",
  contentSha256: "a".repeat(64),
  capability: "node.build",
};
const config = (value?: string) =>
  Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromEnv({
      env: value === undefined ? {} : { T3CODE_FACTORY_REMOTE_REVIEWS: value },
    }),
  );
const request: AgentTurnDispatchRequest = {
  dispatchId: "disp",
  correlationId: "corr",
  projectId: "alpha",
  requestId: "request",
  nodeId: "review",
  stepId: "review",
  attemptId: "one",
  providerFamily: "codex",
  model: pin.model,
  prompt: "Review",
  timeoutMs: 60000,
  role: "reviewer",
};

it.effect("requires one project per worker and one route per project", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* reviewRoutes.pipe(config()), []);
    assert.deepStrictEqual(yield* reviewRoutes.pipe(config(JSON.stringify([pin]))), [pin]);
    for (const value of [
      "",
      "bad",
      JSON.stringify([{ ...pin, extra: true }]),
      JSON.stringify([pin, { ...pin, workerId: "other" }]),
      JSON.stringify([pin, { ...pin, projectId: "other" }]),
    ]) {
      assert.isNull(yield* reviewRoutes.pipe(config(value)));
    }
  }),
);

it.effect("never launches a local review on configuration or persistence errors", () =>
  Effect.gen(function* () {
    const local = AgentTurnTransportPort.of({
      dispatchTurn: () =>
        Effect.succeed({ threadId: "local", turnId: "local", text: "ok", status: "completed" }),
    });
    for (const raw of ["bad", JSON.stringify([pin])]) {
      const routed = yield* routeReviews(local, undefined).pipe(config(raw));
      yield* Effect.flip(routed.dispatchTurn(request));
      assert.strictEqual(
        (yield* routed.dispatchTurn({ ...request, role: "builder" })).threadId,
        "local",
      );
    }
    const regular = yield* routeReviews(local, undefined).pipe(config());
    assert.strictEqual((yield* regular.dispatchTurn(request)).threadId, "local");
    yield* Effect.flip(regular.dispatchTurn({ ...request, threadId: "factory-review:old" }));
  }),
);

it.effect("wires preflight into the live layer even when local thread services are absent", () =>
  Effect.gen(function* () {
    const service = yield* AgentTurnTransportPort;
    assert.isDefined(service.preflight);
    const failure = yield* Effect.flip(service.preflight!(request));
    assert.strictEqual(failure.reason, "invalid_input");
  }).pipe(
    Effect.provide(makeLiveAgentTurnTransportLayer({ forceEnabled: true })),
    config("invalid"),
  ),
);

it.effect(
  "fails closed for a shared agent worker or invalid builder config without blocking unrelated roles",
  () =>
    Effect.gen(function* () {
      const local = AgentTurnTransportPort.of({
        dispatchTurn: () =>
          Effect.succeed({ threadId: "local", turnId: "local", text: "ok", status: "completed" }),
      });
      for (const raw of [
        "",
        "{}",
        JSON.stringify([pin, pin]),
        JSON.stringify([{ ...pin, syncFromCoordinator: 1 }]),
      ]) {
        const routed = yield* routeReviews(local, undefined).pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnv({ env: { T3CODE_FACTORY_REMOTE_BUILDERS: raw } }),
          ),
        );
        yield* Effect.flip(routed.preflight!({ ...request, role: "builder" }));
        yield* Effect.flip(routed.dispatchTurn({ ...request, role: "builder" }));
        assert.equal((yield* routed.dispatchTurn(request)).threadId, "local");
      }
      const same = JSON.stringify([{ ...pin, syncFromCoordinator: true }]);
      const routed = yield* routeReviews(local, yield* SqlClient.SqlClient).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({
            env: { T3CODE_FACTORY_REMOTE_REVIEWS: same, T3CODE_FACTORY_REMOTE_BUILDERS: same },
          }),
        ),
      );
      for (const role of ["builder", "reviewer"]) {
        const failure = yield* Effect.flip(routed.dispatchTurn({ ...request, role }));
        assert.include(failure.message, "dedicated worker");
      }
      assert.equal((yield* routed.dispatchTurn({ ...request, role: "planner" })).threadId, "local");
      yield* Effect.flip(
        routed.dispatchTurn({ ...request, role: "planner", threadId: "factory-build:old" }),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("reads the project's builds switch on each launch when the server does not decide", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE factory_plugin_project_bindings (project_id TEXT, plugin_name TEXT,
      enabled INTEGER, requires_review INTEGER, updated_at_ms INTEGER)`;
    const service = yield* AgentTurnTransportPort;
    const reason = () =>
      Effect.flip(service.preflight!(request)).pipe(Effect.map((failure) => failure.message));
    assert.include(yield* reason(), "switched off for this project");
    yield* sql`INSERT INTO factory_plugin_project_bindings
      VALUES (${request.projectId}, 'factory.builds', 1, 0, 1)`;
    // Past the switch, the route's own check answers instead.
    assert.notInclude(yield* reason(), "switched off");
    yield* sql`UPDATE factory_plugin_project_bindings SET enabled = 0`;
    assert.include(yield* reason(), "switched off for this project");
  }).pipe(
    Effect.provide(makeLiveAgentTurnTransportLayer()),
    config("invalid"),
    Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
  ),
);
