import { assert, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { AuthSessionId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { BudgetEnforcementPort } from "../org/budgets/BudgetEnforcementPort.ts";
import * as BudgetTracker from "../org/budgets/BudgetTracker.ts";
import * as RunOutcomeLedger from "../org/budgets/RunOutcomeLedger.ts";
import { runOrgPolicyMigrations } from "../org/policies/OrgPolicyMigrations.ts";
import * as Roles from "../roles/ProjectRoleStore.ts";
import { runRolesMigrations } from "../roles/RolesMigrations.ts";
import * as Ledger from "./ExecutionLedgerStore.ts";
import { runExecutionLedgerMigrations } from "./testkit/LedgerMigrations.ts";
import { handleMemberSettings } from "./MemberSettings.ts";

const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
const outcomes = RunOutcomeLedger.layer.pipe(Layer.provide(sqlite));
const services = Layer.mergeAll(
  sqlite,
  Roles.layer.pipe(Layer.provide(sqlite)),
  Ledger.layerWith({ checkBuilds: false }).pipe(Layer.provide(sqlite)),
  BudgetTracker.layer.pipe(Layer.provide(Layer.mergeAll(sqlite, outcomes))),
);
const projectId = ProjectId.make("p");
const init = Effect.gen(function* () {
  yield* runRolesMigrations();
  yield* runExecutionLedgerMigrations();
  yield* runOrgPolicyMigrations();
  const store = yield* Roles.ProjectRoleStore;
  for (const name of ["owner", "alice", "bob", "outsider"]) {
    const actorId = SteeringAuthorId.make(name);
    yield* store.registerPrincipal({ actorId, subject: "user-" + name, displayName: name });
    if (name !== "outsider")
      yield* store.setRole({ projectId, actorId, role: name === "owner" ? "owner" : "pm" });
  }
});
const request = (actor: string, data: Record<string, unknown>) =>
  Effect.gen(function* () {
    const req = HttpServerRequest.fromWeb(
      new Request("http://localhost/api/factory/member-settings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId, expectedActor: actor, ...data }),
      }),
    );
    yield* req.arrayBuffer;
    const res = yield* handleMemberSettings(req, {
      subject: "user-" + actor,
      sessionId: AuthSessionId.make("session-" + actor),
      method: "bearer-access-token",
      scopes: [AuthOrchestrationOperateScope],
    });
    const body = yield* Effect.promise(() => HttpServerResponse.toWeb(res).text());
    return { status: res.status, body };
  });

it.effect(
  "keeps private model choices and usage scoped to the caller, with owner-only shared settings",
  () =>
    Effect.gen(function* () {
      yield* init;
      const selection = { instanceId: "codex", model: "personal-model" };
      assert.strictEqual((yield* request("outsider", { action: "read" })).status, 403);
      assert.strictEqual((yield* request("alice", { action: "shared", selection })).status, 403);
      assert.strictEqual(
        (yield* request("alice", { action: "personal", expectedActor: "bob", selection })).status,
        403,
      );
      assert.strictEqual(
        (yield* request("alice", { action: "personal", actorId: "bob", selection })).status,
        400,
      );
      assert.strictEqual(
        (yield* request("alice", {
          action: "personal",
          selection: { ...selection, token: "discard" },
        })).status,
        400,
      );
      assert.strictEqual((yield* request("alice", { action: "personal", selection })).status, 200);
      assert.strictEqual(
        (yield* request("owner", {
          action: "shared",
          selection: { ...selection, model: "team-model" },
        })).status,
        200,
      );
      const alice = yield* request("alice", { action: "read" });
      assert.include(alice.body, "personal-model");
      assert.include(alice.body, "team-model");
      assert.notInclude(alice.body, "bob");
      assert.notInclude((yield* request("owner", { action: "read" })).body, "personal-model");
      assert.notInclude((yield* request("bob", { action: "read" })).body, "personal-model");
      assert.strictEqual(
        (yield* request("alice", { action: "read", projectId: "other" })).status,
        403,
      );
      yield* (yield* Roles.ProjectRoleStore).revokeRole({
        projectId,
        actorId: SteeringAuthorId.make("alice"),
      });
      assert.strictEqual((yield* request("alice", { action: "read" })).status, 403);
    }).pipe(Effect.provide(services)),
);

it.effect(
  "serializes a capped member across requests without blocking other users or allowing unattributed bypass",
  () =>
    Effect.gen(function* () {
      yield* init;
      const sql = yield* SqlClient.SqlClient;
      const ledger = yield* Ledger.ExecutionLedgerStore;
      const budget = yield* BudgetEnforcementPort;
      const cap = { action: "cap", actorId: "alice", expectedMaxCostUsd: null, maxCostUsd: 0.8 };
      assert.strictEqual((yield* request("alice", cap)).status, 403);
      assert.strictEqual((yield* request("owner", { ...cap, actorId: "outsider" })).status, 403);
      assert.strictEqual((yield* request("owner", { ...cap, maxCostUsd: -1 })).status, 400);
      assert.strictEqual((yield* request("owner", cap)).status, 200);
      const reserve = (requestId: string, actor?: string) =>
        Effect.gen(function* () {
          const { correlationId } = yield* ledger.createCorrelation({
            requestId,
            projectId,
            ...(actor ? { pmActorId: actor } : {}),
          });
          return yield* ledger.reserveDispatch({
            correlationId,
            dispatchId: requestId,
            nodeId: "n",
            stepId: "s",
            attemptId: "a",
            providerFamily: "codex",
            model: "gpt",
            metering: {
              projectId,
              requestId: FactoryRequestId.make(requestId),
              budget,
              inputDigest: "hash",
              continuationThreadId: null,
            },
          });
        });
      assert.strictEqual(
        (yield* Effect.flip(reserve("unattributed"))).reason,
        "budget_cap_reached",
      );
      yield* reserve("a", "alice");
      const pending = yield* request("alice", { action: "read" });
      assert.include(pending.body, '"pending":1');
      assert.include(pending.body, '"spentUsd":0');
      assert.include(pending.body, '"turns":0');
      assert.strictEqual((yield* Effect.flip(reserve("a2", "alice"))).reason, "budget_cap_reached");
      yield* reserve("b", "bob");
      yield* sql`UPDATE factory_dispatch_outbox SET settled_at_ms=5,status='completed',cost_usd=0.1 WHERE dispatch_id='a'`;
      yield* reserve("second", "alice");
      yield* sql`UPDATE factory_dispatch_outbox SET settled_at_ms=6,status='completed',cost_usd=0.7 WHERE dispatch_id='second'`;
      yield* ledger.updateCorrelation(
        (yield* sql<{
          correlation_id: string;
        }>`SELECT correlation_id FROM factory_dispatch_outbox WHERE dispatch_id='a'`)[0]!
          .correlation_id,
        { pmActorId: "bob" },
      );
      assert.strictEqual((yield* Effect.flip(reserve("a3", "alice"))).reason, "budget_cap_reached");
      assert.include((yield* request("alice", { action: "read" })).body, '"spentUsd":0.8');
      assert.strictEqual((yield* sql`SELECT * FROM factory_dispatch_outbox`).length, 3);
      assert.strictEqual(
        (yield* request("owner", { ...cap, expectedMaxCostUsd: 0.8, maxCostUsd: null })).status,
        200,
      );
      yield* reserve("a4", "alice");
      yield* sql`UPDATE factory_dispatch_outbox SET settled_at_ms=7,status='interrupted',cost_usd=0,
        usage_json='{"cancelledBeforePickup":true}' WHERE dispatch_id='a4'`;
      assert.include((yield* request("alice", { action: "read" })).body, '"turns":2');
      yield* sql`UPDATE factory_dispatch_outbox SET status='failed' WHERE dispatch_id='a4'`;
      assert.include((yield* request("alice", { action: "read" })).body, '"turns":2');
      assert.strictEqual((yield* sql`SELECT * FROM factory_member_cap_history`).length, 2);
    }).pipe(Effect.provide(services)),
);

it.effect("only global operators can set a server-wide setup default", () =>
  Effect.gen(function* () {
    yield* init;
    const store = yield* Roles.ProjectRoleStore;
    yield* store.registerPrincipal({
      actorId: SteeringAuthorId.make("global"),
      subject: "user-global",
      displayName: "Global",
      globalOperator: true,
    });
    const change = {
      action: "organization",
      selection: { instanceId: "codex", model: "org-model" },
    };
    assert.strictEqual((yield* request("owner", change)).status, 403);
    assert.strictEqual((yield* request("global", { ...change, projectId: "another" })).status, 200);
    assert.include((yield* request("alice", { action: "read" })).body, "org-model");
    assert.strictEqual(
      (yield* request("global", { action: "organization", selection: null })).status,
      200,
    );
    assert.notInclude((yield* request("alice", { action: "read" })).body, "org-model");
  }).pipe(Effect.provide(services)),
);

it.effect("rejects stale cap replacement and removal, including zero versus unlimited", () =>
  Effect.gen(function* () {
    yield* init;
    const sql = yield* SqlClient.SqlClient;
    const cap = { action: "cap", actorId: "alice", maxCostUsd: 0 };
    assert.strictEqual((yield* request("owner", { ...cap, expectedMaxCostUsd: null })).status, 200);
    assert.strictEqual(
      (yield* request("owner", { ...cap, expectedMaxCostUsd: null, maxCostUsd: 25 })).status,
      409,
    );
    assert.strictEqual(
      (yield* request("owner", { ...cap, expectedMaxCostUsd: 12, maxCostUsd: null })).status,
      409,
    );
    assert.strictEqual((yield* request("owner", { ...cap, maxCostUsd: null })).status, 400);
    assert.include((yield* request("alice", { action: "read" })).body, '"maxCostUsd":0');
    assert.strictEqual((yield* sql`SELECT * FROM factory_member_cap_history`).length, 1);
    assert.strictEqual(
      (yield* request("owner", { ...cap, expectedMaxCostUsd: 0, maxCostUsd: null })).status,
      200,
    );
    assert.strictEqual((yield* sql`SELECT * FROM factory_member_cap_history`).length, 2);
  }).pipe(Effect.provide(services)),
);
