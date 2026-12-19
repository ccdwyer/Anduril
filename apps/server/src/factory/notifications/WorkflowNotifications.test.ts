import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  FACTORY_NOTIFICATIONS_PLUGIN,
  ProjectId,
  SteeringAuthorId,
  TrimmedNonEmptyString,
  type PluginProjectBinding,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { PluginHostPort } from "../plugins/host/PluginHostPort.ts";
import { makeFakeProjectRoleStore } from "../fleet/fakes/FakeFleetPorts.ts";
import { ProjectRoleError, ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { runInterpreterMigrations } from "../interpreter/InterpreterMigrations.ts";
import { runComplianceMigrations } from "../ops/audit/ComplianceMigrations.ts";
import { runFactoryPluginMigrations } from "../plugins/host/PluginMigrations.ts";
import * as PluginRegistry from "../plugins/host/PluginRegistry.ts";
import * as PluginRpc from "../plugins/host/PluginRpc.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import {
  dispatchNext,
  notificationManifest,
  readNotificationSummary,
  recordPolicy,
} from "./WorkflowNotifications.ts";
import { raiseOperatorAlert, readAlertChannel, readUndeliveredAlerts } from "./OperatorAlerts.ts";

const projectId = ProjectId.make("alpha");
const actorId = SteeringAuthorId.make("owner");
const session = {
  subject: "user:owner",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};
const config = ConfigProvider.fromUnknown({
  T3CODE_FACTORY_NOTIFICATION_TARGETS_JSON:
    '[{"id":"ops","projectId":"alpha","url":"https://example.invalid/private","format":"generic"},{"id":"slack","projectId":"alpha","url":"https://hooks.slack.com/services/test","format":"slack"},{"id":"foreign","projectId":"beta","url":"https://example.invalid/other","format":"generic"}]',
});
it.effect(
  "pins authorized targets, queues matching transitions, honors freeze, refuses stale edits and holds ambiguous posts",
  () => {
    const roles = makeFakeProjectRoleStore();
    const layer = PluginRpc.layer.pipe(
      Layer.provideMerge(Layer.succeed(ProjectRolePort, roles.service)),
      Layer.provideMerge(PluginRegistry.layer),
      Layer.provideMerge(SteeringIdentity.layer),
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    );
    return Effect.gen(function* () {
      yield* runFactoryPluginMigrations();
      yield* runInterpreterMigrations();
      yield* runFactorySteeringMigrations();
      yield* runComplianceMigrations();
      const sql = yield* SqlClient.SqlClient;
      const rpc = yield* PluginRpc.PluginRpc;
      yield* (yield* PluginHostPort).registerPlugin(notificationManifest);
      roles.registerPrincipal({ subject: session.subject, actorId, displayName: "Owner" });
      const store = (target: string, expectedUpdatedAtMs: number | null = null, enabled = true) =>
        rpc.bindPluginProject(
          {
            projectId,
            pluginName: FACTORY_NOTIFICATIONS_PLUGIN,
            enabled,
            expectedUpdatedAtMs,
            config: {
              rules: [
                { trigger: "done", target, enabled: true },
                { trigger: "needs_attention", target: "slack", enabled: true },
                { trigger: "lane_entered", target, enabled: true, nodeId: "build" },
                { trigger: "blocked", target, enabled: true, workflowId: "other" },
              ],
            },
          },
          session,
        );
      yield* roles.service.setRole({ projectId, actorId, role: "pm" });
      assert.strictEqual((yield* Effect.flip(store("ops"))).reason, "not_permitted");
      yield* roles.service.setRole({ projectId, actorId, role: "owner" });
      assert.strictEqual((yield* Effect.flip(store("foreign"))).reason, "invalid_config");
      const { binding } = yield* store("ops");
      assert.strictEqual((yield* Effect.flip(store("ops"))).reason, "invalid_config");
      assert.strictEqual(
        (yield* Effect.flip(store("https://example.invalid", binding.updatedAtMs))).reason,
        "invalid_config",
      );
      const invalid = yield* Effect.flip(
        store("https://example.invalid/private", binding.updatedAtMs, false),
      );
      assert.strictEqual(invalid.reason, "invalid_config");
      assert.notInclude(invalid.message, "private");
      const summary = () => rpc.listPlugins({ projectId, kind: "action" }, session);
      assert.deepStrictEqual((yield* summary()).notificationTargets, [
        { id: "ops", format: "generic" },
        { id: "slack", format: "slack" },
      ]);
      yield* sql`INSERT INTO factory_interpreter_runs (
    run_id,project_id,workflow_id,version,canonical_sha256,template_pins_json,node_ids_json,
    definition_snapshot_json,input_json,idempotency_key,status,current_node_id,completed_node_ids_json,
    execution_context_json,pinned_at_ms,started_at_ms,updated_at_ms
  ) VALUES ('run','alpha','wf',1,${"a".repeat(64)},'{}','[]','{}','{"private":"must not send"}','key','running','build','[]','{}',1,1,1)`;
      yield* sql`UPDATE factory_interpreter_runs SET status='waiting_approval',current_node_id='gate'`;
      const sent: string[] = [];
      const send = (_url: string, body: string) =>
        Effect.sync(() => {
          sent.push(body);
          return { status: 200 };
        });
      yield* sql`INSERT INTO factory_steering_control_changes(mode,previous_mode,set_by,role,reason,set_at) VALUES ('freeze','open','owner','owner','test','now')`;
      assert.isUndefined(yield* dispatchNext(send));
      yield* sql`DELETE FROM factory_steering_control_changes`;
      yield* sql`INSERT INTO factory_restore_recovery_state(singleton_id,mode,updated_at_ms)
        VALUES(1,'read_only_recovery',1)`;
      assert.isUndefined(yield* dispatchNext(send));
      assert.isEmpty(sent);
      assert.deepStrictEqual(
        (yield* summary()).notificationReceipts?.map((r) => r.status),
        ["pending", "pending"],
      );
      yield* sql`UPDATE factory_restore_recovery_state SET mode='normal'`;
      const partial = ConfigProvider.fromUnknown({
        T3CODE_FACTORY_NOTIFICATION_TARGETS_JSON: JSON.stringify([
          { projectId, id: "ops", format: "generic", url: "https://example.invalid/private" },
          { projectId: "beta", id: "ops", format: "unsupported" },
          { projectId, id: "ambiguous", format: "generic", url: "https://example.invalid/foo" },
          { projectId, id: "ambiguous", format: "unsupported" },
        ]),
      });
      const visible = yield* summary().pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, partial),
      );
      assert.deepStrictEqual(visible.notificationTargets, [{ id: "ops", format: "generic" }]);
      assert.strictEqual(
        yield* dispatchNext(send).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, partial),
        ),
        "delivered",
      );
      assert.isFalse(sent[0]!.includes("private"));
      assert.strictEqual(yield* dispatchNext(send), "delivered");
      assert.include(sent[1]!, "text");
      yield* sql`UPDATE factory_interpreter_runs SET status='failed'`;
      yield* sql`UPDATE factory_interpreter_runs SET status='completed'`;
      yield* sql`UPDATE factory_interpreter_runs SET status='completed'`;
      assert.deepStrictEqual(
        (yield* summary()).notificationReceipts?.map((r) => r.trigger),
        ["done", "needs_attention", "lane_entered"],
      );
      assert.strictEqual(yield* dispatchNext(() => Effect.fail("unknown" as const)), "unknown");
      yield* TestClock.adjust("16 minutes");
      assert.isUndefined(yield* dispatchNext(send));
      assert.deepStrictEqual(
        (yield* summary()).notificationReceipts?.map((r) => r.status),
        ["unknown", "delivered", "delivered"],
      );
      yield* sql`UPDATE factory_interpreter_runs SET status='waiting_approval'`;
      yield* store("ops", binding.updatedAtMs);
      assert.strictEqual((yield* summary()).notificationReceipts?.[0]?.status, "superseded");
      yield* sql`UPDATE factory_interpreter_runs SET status='completed'`;
      yield* roles.service.revokeRole({ projectId, actorId, role: "owner" });
      assert.isUndefined(yield* dispatchNext(send));
      assert.strictEqual((yield* summary()).notificationReceipts?.[0]?.status, "held");
      assert.strictEqual(sent.length, 2);
      yield* roles.service.setRole({ projectId, actorId, role: "owner" });
      yield* sql`UPDATE factory_interpreter_runs SET status='waiting_approval'`;
      yield* sql`UPDATE factory_notification_events SET state='sending', attempted_ms=-61000 WHERE state='pending'`;
      yield* sql`INSERT INTO factory_steering_control_changes(mode,previous_mode,set_by,role,reason,set_at) VALUES ('freeze','open','owner','owner','test','now')`;
      assert.strictEqual((yield* summary()).notificationReceipts?.[0]?.status, "unknown");
      assert.isUndefined(yield* dispatchNext(send));
      yield* sql`DELETE FROM factory_steering_control_changes`;
      assert.isUndefined(yield* dispatchNext(send));
      assert.strictEqual(sent.length, 2);
      yield* sql`UPDATE factory_interpreter_runs SET status='completed'`;
      const rotated = ConfigProvider.fromUnknown({
        T3CODE_FACTORY_NOTIFICATION_TARGETS_JSON:
          '[{"id":"ops","projectId":"alpha","url":"https://example.invalid/rotated","format":"generic"}]',
      });
      assert.isUndefined(
        yield* dispatchNext(send).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, rotated),
        ),
      );
      assert.strictEqual((yield* summary()).notificationReceipts?.[0]?.status, "held");
      assert.strictEqual(sent.length, 2);
      yield* sql`UPDATE factory_interpreter_runs SET status='waiting_approval'`;
      const host = yield* PluginHostPort;
      yield* host.registerPlugin({
        ...notificationManifest,
        version: TrimmedNonEmptyString.make("2.0.0"),
        capabilities: [
          ...notificationManifest.capabilities,
          TrimmedNonEmptyString.make("new.permission"),
        ],
      });
      const paused = (yield* summary()).bindings.find(
        (b) => b.pluginName === FACTORY_NOTIFICATIONS_PLUGIN,
      );
      assert.isFalse(paused?.enabled);
      assert.isUndefined(yield* dispatchNext(send));
      assert.strictEqual((yield* summary()).notificationReceipts?.[0]?.status, "held");
      assert.strictEqual(sent.length, 2);
      yield* store("ops", paused!.updatedAtMs);
      yield* sql`UPDATE factory_interpreter_runs SET status='completed'`;
      assert.strictEqual(yield* dispatchNext(send), "delivered");
      assert.strictEqual(sent.length, 3);

      yield* sql`UPDATE factory_interpreter_runs SET status='running',current_node_id='build'`;
      assert.strictEqual(yield* dispatchNext(() => Effect.succeed({ status: 429 })), "pending");
      yield* sql`UPDATE factory_interpreter_runs SET status='cancelled'`;
      const cancelled = (yield* summary()).notificationReceipts?.[0];
      yield* TestClock.adjust("1 minute");
      yield* dispatchNext(send);
      assert.strictEqual(sent.length, 3);
      assert.strictEqual(cancelled?.trigger, "lane_entered");
      assert.strictEqual(cancelled?.status, "run_advanced");
      assert.strictEqual((yield* summary()).notificationReceipts?.[0]?.status, "run_advanced");

      // The destination received completion while the earlier lane update was rate-limited.
      yield* sql`UPDATE factory_interpreter_runs SET status='running',current_node_id='plan'`;
      yield* sql`UPDATE factory_interpreter_runs SET current_node_id='build'`;
      assert.strictEqual(yield* dispatchNext(() => Effect.succeed({ status: 429 })), "pending");
      yield* sql`UPDATE factory_interpreter_runs SET status='completed'`;
      assert.strictEqual(yield* dispatchNext(send), "delivered");
      assert.include(sent.at(-1)!, "done");
      yield* TestClock.adjust("1 minute");
      yield* dispatchNext(send);
      assert.strictEqual(sent.length, 4);
      assert.strictEqual((yield* summary()).notificationReceipts?.[1]?.status, "run_advanced");

      yield* sql`UPDATE factory_interpreter_runs SET status='running',current_node_id='plan'`;
      yield* sql`UPDATE factory_interpreter_runs SET current_node_id='build'`;
      yield* sql`UPDATE factory_interpreter_runs SET status='completed'`;
      assert.strictEqual(yield* dispatchNext(send), "delivered");
      assert.include(sent.at(-1)!, "lane_entered");
      assert.strictEqual(yield* dispatchNext(send), "delivered");
      assert.include(sent.at(-1)!, "done");
    }).pipe(Effect.provide(layer), Effect.provideService(ConfigProvider.ConfigProvider, config));
  },
);

const installPolicy = Effect.fn("test.installPolicy")(function* (
  config: PluginProjectBinding["config"],
  project = projectId,
) {
  yield* runFactoryPluginMigrations();
  const host = yield* PluginHostPort;
  yield* host.registerPlugin(notificationManifest);
  const binding = yield* host.bindProject({
    projectId: project,
    pluginName: FACTORY_NOTIFICATIONS_PLUGIN,
    enabled: true,
    config,
  });
  yield* recordPolicy(yield* SqlClient.SqlClient, binding, actorId);
});

const queueTwoProjects = Effect.fn("test.queueTwoProjects")(function* (
  roles: ReturnType<typeof makeFakeProjectRoleStore>,
) {
  yield* runInterpreterMigrations();
  yield* runFactorySteeringMigrations();
  yield* runComplianceMigrations();
  const sql = yield* SqlClient.SqlClient;
  for (const [project, target] of [
    ["alpha", "ops"],
    ["beta", "foreign"],
  ] as const) {
    const id = ProjectId.make(project);
    yield* roles.service.setRole({ projectId: id, actorId, role: "owner" });
    yield* installPolicy({ rules: [{ trigger: "done", target, enabled: true }] }, id);
    yield* sql`INSERT INTO factory_interpreter_runs (
    run_id,project_id,workflow_id,version,canonical_sha256,template_pins_json,node_ids_json,
    definition_snapshot_json,input_json,idempotency_key,status,current_node_id,completed_node_ids_json,
    execution_context_json,pinned_at_ms,started_at_ms,updated_at_ms
  ) VALUES (${project},${project},'wf',1,${"a".repeat(64)},'{}','[]','{}','{}',${project},'completed','done','[]','{}',1,1,1)`;
  }
  return sql;
});

it.effect("holds a malformed policy actor without starving the next project", () => {
  const roles = makeFakeProjectRoleStore();
  return Effect.gen(function* () {
    const sql = yield* queueTwoProjects(roles);
    yield* sql`UPDATE factory_notification_policies SET actor=' ' WHERE project_id='alpha'`;
    const sent: string[] = [];
    const send = (url: string) =>
      Effect.sync(() => {
        sent.push(url);
        return { status: 200 };
      });
    yield* dispatchNext(send);
    assert.strictEqual(
      (yield* readNotificationSummary(sql, projectId)).notificationReceipts[0]?.status,
      "held",
    );
    assert.strictEqual(yield* dispatchNext(send), "delivered");
    assert.deepStrictEqual(sent, ["https://example.invalid/other"]);
  }).pipe(
    Effect.provide(
      PluginRegistry.layer.pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
    Effect.provideService(ProjectRolePort, roles.service),
    Effect.provideService(ConfigProvider.ConfigProvider, config),
  );
});

it.effect(
  "defers a failed access check without blocking another project or using its HTTP retry",
  () => {
    const roles = makeFakeProjectRoleStore();
    let checks = 0;
    return Effect.gen(function* () {
      const sql = yield* queueTwoProjects(roles);
      const sent: string[] = [];
      const send = (url: string) =>
        Effect.sync(() => {
          sent.push(url);
          return { status: sent.length === 2 ? 429 : 200 };
        });
      yield* dispatchNext(send);
      yield* dispatchNext(send);
      assert.deepStrictEqual(sent, ["https://example.invalid/other"]);
      assert.strictEqual(
        (yield* readNotificationSummary(sql, projectId)).notificationReceipts[0]?.status,
        "access_pending",
      );
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(yield* dispatchNext(send), "pending");
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(yield* dispatchNext(send), "delivered");
      assert.deepStrictEqual(sent.slice(1), [
        "https://example.invalid/private",
        "https://example.invalid/private",
      ]);
    }).pipe(
      Effect.provide(
        PluginRegistry.layer.pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
      Effect.provideService(ProjectRolePort, {
        ...roles.service,
        canAccessProject: (input) =>
          input.projectId === projectId && checks++ === 0
            ? Effect.fail(
                new ProjectRoleError({ reason: "store", message: "policy read unavailable" }),
              )
            : roles.service.canAccessProject(input),
      }),
      Effect.provideService(ConfigProvider.ConfigProvider, config),
    );
  },
);

it.effect("retires stale approval and blocked alerts even if the same gate opens again", () => {
  const roles = makeFakeProjectRoleStore();
  return Effect.gen(function* () {
    yield* runInterpreterMigrations();
    yield* runFactorySteeringMigrations();
    yield* runComplianceMigrations();
    const sql = yield* SqlClient.SqlClient;
    yield* roles.service.setRole({ projectId, actorId, role: "owner" });
    yield* installPolicy({
      rules: [
        { trigger: "needs_attention", target: "ops", enabled: true },
        { trigger: "blocked", target: "ops", enabled: true },
      ],
    });
    yield* sql`INSERT INTO factory_interpreter_runs (
      run_id,project_id,workflow_id,version,canonical_sha256,template_pins_json,node_ids_json,
      definition_snapshot_json,input_json,idempotency_key,status,current_node_id,completed_node_ids_json,
      execution_context_json,pinned_at_ms,started_at_ms,updated_at_ms
    ) VALUES ('run','alpha','wf',1,${"a".repeat(64)},'{}','[]','{}','{}','key','waiting_approval','gate','[]','{}',1,1,1)`;
    assert.strictEqual(yield* dispatchNext(() => Effect.succeed({ status: 429 })), "pending");
    yield* sql`UPDATE factory_interpreter_runs SET status='budget_exceeded'`;
    yield* sql`UPDATE factory_interpreter_runs SET status='waiting_approval'`;
    const statuses = () =>
      readNotificationSummary(sql, projectId).pipe(
        Effect.map(({ notificationReceipts }) => notificationReceipts.map((r) => r.status)),
      );
    const queued = yield* statuses();
    yield* TestClock.adjust("1 minute");
    const sent: string[] = [];
    const send = (_url: string, body: string) =>
      Effect.sync(() => {
        sent.push(body);
        return { status: 200 };
      });
    for (let i = 0; i < 3; i++) yield* dispatchNext(send);
    assert.strictEqual(sent.length, 1);
    assert.deepStrictEqual(queued, ["pending", "run_advanced", "run_advanced"]);
    assert.deepStrictEqual(yield* statuses(), ["delivered", "run_advanced", "run_advanced"]);

    // The decision commits before the workflow follower can resume the run.
    yield* sql`UPDATE factory_interpreter_runs SET status='running',current_node_id='next'`;
    yield* sql`INSERT INTO factory_steering_decisions (decision_id,request_id,card_json,state,opened_at)
      VALUES ('gate:run:next:release','ticket','{"projectId":"alpha"}','open','2026-12-11')`;
    yield* sql`UPDATE factory_interpreter_runs SET status='waiting_approval',pending_decision_id='gate:run:next:release'`;
    assert.strictEqual((yield* statuses())[0], "pending");
    yield* sql`UPDATE factory_steering_decisions SET state='closed',action='approve' WHERE decision_id='gate:run:next:release'`;
    const afterDecision = yield* statuses();
    yield* dispatchNext(send);
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(afterDecision[0], "run_advanced");
    assert.strictEqual((yield* statuses())[0], "run_advanced");
  }).pipe(
    Effect.provide(
      PluginRegistry.layer.pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
    Effect.provideService(ProjectRolePort, roles.service),
    Effect.provideService(ConfigProvider.ConfigProvider, config),
  );
});

it.effect(
  "defers a quiet destination through midnight without delaying another or spending a retry",
  () => {
    const roles = makeFakeProjectRoleStore();
    const destination = (id: string, timeZone: string) => ({
      projectId,
      id,
      url: `https://example.invalid/${id}`,
      format: "generic",
      quietHours: { start: "22:00", end: "07:00", timeZone },
    });
    const targets = ConfigProvider.fromUnknown({
      T3CODE_FACTORY_NOTIFICATION_TARGETS_JSON: JSON.stringify([
        destination("east", "America/New_York"),
        destination("west", "America/Los_Angeles"),
        destination("invalid", "Unknown/Zone"),
      ]),
    });
    return Effect.gen(function* () {
      yield* runInterpreterMigrations();
      yield* runFactorySteeringMigrations();
      yield* runComplianceMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* TestClock.setTime(Date.parse("2026-12-12T03:00:00Z"));
      yield* roles.service.setRole({ projectId, actorId, role: "owner" });
      yield* installPolicy({
        rules: ["east", "west"].map((target) => ({ target, trigger: "done", enabled: true })),
      });
      yield* sql`INSERT INTO factory_interpreter_runs (
      run_id,project_id,workflow_id,version,canonical_sha256,template_pins_json,node_ids_json,
      definition_snapshot_json,input_json,idempotency_key,status,current_node_id,completed_node_ids_json,
      execution_context_json,pinned_at_ms,started_at_ms,updated_at_ms
    ) VALUES ('run','alpha','wf',1,${"a".repeat(64)},'{}','[]','{}','{}','key','completed','done','[]','{}',1,1,1)`;
      const sent: string[] = [];
      const send = (url: string) =>
        Effect.sync(() => {
          sent.push(url);
          return { status: sent.length === 2 ? 429 : 200 };
        });
      yield* dispatchNext(send);
      yield* dispatchNext(send);
      assert.deepStrictEqual(sent, ["https://example.invalid/west"]);
      const summary = yield* readNotificationSummary(sql, projectId);
      assert.deepStrictEqual(
        summary.notificationTargets.map((t) => t.id),
        ["east", "west"],
      );
      assert.strictEqual(
        summary.notificationReceipts.find((r) => r.target === "east")?.status,
        "quiet_hours",
      );
      yield* TestClock.setTime(Date.parse("2026-12-12T11:59:59Z"));
      assert.isUndefined(yield* dispatchNext(send));
      yield* TestClock.adjust("1 second");
      assert.strictEqual(yield* dispatchNext(send), "pending");
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(yield* dispatchNext(send), "delivered");
      assert.deepStrictEqual(sent.slice(1), [
        "https://example.invalid/east",
        "https://example.invalid/east",
      ]);
      yield* TestClock.setTime(Date.parse("2026-12-13T03:00:00Z"));
      yield* installPolicy({ rules: [{ target: "east", trigger: "done", enabled: true }] });
      yield* sql`UPDATE factory_interpreter_runs SET status='running'`;
      yield* sql`UPDATE factory_interpreter_runs SET status='completed'`;
      const replacement = ConfigProvider.fromUnknown({
        T3CODE_FACTORY_NOTIFICATION_TARGETS_JSON: JSON.stringify([
          { ...destination("east", "America/New_York"), url: "https://example.invalid/new" },
        ]),
      });
      const receipt = readNotificationSummary(sql, projectId).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, replacement),
        Effect.map((result) => result.notificationReceipts[0]),
      );
      const queued = yield* receipt;
      assert.notProperty(queued, "fingerprint");
      yield* dispatchNext(send).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, replacement),
      );
      const afterRotation = yield* receipt;
      yield* TestClock.adjust("10 hours");
      yield* dispatchNext(send);
      assert.strictEqual(sent.length, 3);
      assert.notStrictEqual(queued?.status, "quiet_hours");
      assert.strictEqual(afterRotation?.status, "held");
    }).pipe(
      Effect.provide(
        PluginRegistry.layer.pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
      Effect.provideService(ProjectRolePort, roles.service),
      Effect.provideService(ConfigProvider.ConfigProvider, targets),
    );
  },
);

it.effect("retries a rate-limited delivery once with the original idempotency key", () => {
  const roles = makeFakeProjectRoleStore();
  return Effect.gen(function* () {
    yield* runInterpreterMigrations();
    yield* runFactorySteeringMigrations();
    yield* runComplianceMigrations();
    const sql = yield* SqlClient.SqlClient;
    yield* roles.service.setRole({ projectId, actorId, role: "owner" });
    yield* installPolicy({ rules: [{ trigger: "done", target: "ops", enabled: true }] });
    for (const [checkpoint, retryAfter, delaySeconds] of [
      [1, "Thu, 01 Jan 1970 00:02:00 GMT", 120],
      [2, "120", 120],
      [3, undefined, 60],
      [4, "99999999", 99_999_999],
      [5, "invalid", 60],
      [6, "2", 60],
      [7, "9".repeat(400), null],
    ] as const) {
      yield* sql`INSERT INTO factory_notification_events
        (policy_seq,project_id,run_id,workflow_id,target,fingerprint,event,checkpoint,at_ms)
        SELECT seq,project_id,'run','wf','ops',rules_json->>'$[0].fingerprint','done',${checkpoint},1
        FROM factory_notification_policies`;
      const attempts: string[] = [];
      const send = (_url: string, _body: string, key: string) =>
        Effect.sync(() => {
          attempts.push(key);
          return { status: 429, retryAfter };
        });
      if (delaySeconds === null) {
        assert.strictEqual(yield* dispatchNext(send), "rejected");
        yield* TestClock.adjust("1 day");
        assert.isUndefined(yield* dispatchNext(send));
        assert.strictEqual(attempts.length, 1);
        continue;
      }
      assert.strictEqual(yield* dispatchNext(send), "pending");
      yield* TestClock.adjust((delaySeconds - 1) * 1_000);
      assert.isUndefined(yield* dispatchNext(send));
      yield* TestClock.adjust("1 second");
      assert.strictEqual(yield* dispatchNext(send), "rejected");
      yield* TestClock.adjust("1 minute");
      assert.isUndefined(yield* dispatchNext(send));
      assert.strictEqual(attempts.length, 2);
      assert.strictEqual(attempts[0], attempts[1]);
    }
  }).pipe(
    Effect.provide(
      PluginRegistry.layer.pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
    Effect.provideService(ProjectRolePort, roles.service),
    Effect.provideService(ConfigProvider.ConfigProvider, config),
  );
});

it.effect(
  "operator alerts reach unfiltered blocked rules, say why and where, and count what never arrived",
  () => {
    const roles = makeFakeProjectRoleStore();
    return Effect.gen(function* () {
      yield* runInterpreterMigrations();
      yield* runFactorySteeringMigrations();
      yield* runComplianceMigrations();
      yield* runFactoryPluginMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* roles.service.setRole({ projectId, actorId, role: "owner" });
      const blocked = {
        projectId,
        kind: "verify_blocked",
        subject: "candidate-1",
        reason: "The verifier's build of this head failed.",
        requestId: "req-1",
        runId: "run-1",
      } as const;

      assert.deepStrictEqual(yield* readAlertChannel(sql, projectId), {
        configured: false,
        undeliveredAlerts: 0,
      });
      yield* sql`INSERT INTO factory_steering_decisions(decision_id,card_json,state,opened_at,action)
        VALUES ('gate:one:review:release',json_object('projectId','beta','requiredRole','owner','binding',json_object('headRevision','abc','build','b')),'closed','now','approve')`;
      assert.strictEqual((yield* readAlertChannel(sql, "beta")).hasApprovedBuild, true);
      assert.isUndefined((yield* readAlertChannel(sql, projectId)).hasApprovedBuild);
      yield* sql`UPDATE factory_steering_decisions SET card_json=json_remove(card_json,'$.binding.build') WHERE decision_id='gate:one:review:release'`;
      assert.isUndefined((yield* readAlertChannel(sql, "beta")).hasApprovedBuild);
      assert.strictEqual((yield* raiseOperatorAlert(blocked)).delivery, "no_channel");
      assert.deepStrictEqual(yield* readAlertChannel(sql, projectId), {
        configured: false,
        undeliveredAlerts: 1,
      });

      yield* installPolicy({
        rules: [
          { trigger: "blocked", target: "ops", enabled: true },
          { trigger: "blocked", target: "slack", enabled: true, workflowId: "wf" },
        ],
      });
      assert.isTrue((yield* readAlertChannel(sql, projectId)).configured);
      const breach = yield* raiseOperatorAlert({
        projectId,
        kind: "budget_breached",
        subject: "request req-1",
        reason: "Budget cap reached ($5.10 of $5.00).",
        requestId: "req-1",
        runId: null,
      });
      assert.deepStrictEqual(breach, { seq: breach.seq, delivery: "queued", repeated: false });
      const bodies: unknown[] = [];
      const respond = (status: number) => (_url: string, body: string) =>
        Effect.sync(() => {
          bodies.push(JSON.parse(body));
          return { status };
        });
      assert.strictEqual(yield* dispatchNext(respond(200)), "delivered");
      const { id, ...first } = bodies[0] as { id: string };
      assert.strictEqual(id, `factory-1-${-breach.seq}-req-1`);
      assert.deepStrictEqual(first, {
        event: "budget_breached",
        projectId,
        workflowId: "operator",
        runId: "req-1",
        nodeId: null,
        alert: {
          kind: "budget_breached",
          subject: "request req-1",
          reason: "Budget cap reached ($5.10 of $5.00).",
          requestId: "req-1",
          repeated: false,
          link: "/workflows?factoryProject=alpha&section=run&request=req-1",
        },
      });

      // Blocked again with the same reason: sent once more, marked repeated, and refused.
      assert.deepStrictEqual(yield* raiseOperatorAlert(blocked), {
        seq: breach.seq + 1,
        delivery: "queued",
        repeated: true,
      });
      assert.strictEqual(yield* dispatchNext(respond(500)), "rejected");
      assert.include(bodies[1], { event: "verify_blocked" });
      assert.include((bodies[1] as { alert: object }).alert, { repeated: true });
      assert.strictEqual((yield* raiseOperatorAlert(blocked)).delivery, "repeat_suppressed");
      assert.isUndefined(yield* dispatchNext(respond(200)));

      assert.deepStrictEqual(yield* readAlertChannel(sql, projectId), {
        configured: true,
        undeliveredAlerts: 2,
      });
      assert.deepStrictEqual(yield* readUndeliveredAlerts(sql, 0), [
        { projectId, noChannel: 1, failed: 1 },
      ]);
      const receipts = (yield* readNotificationSummary(sql, projectId)).notificationReceipts;
      assert.deepStrictEqual(
        receipts.map((r) => [r.trigger, r.target, r.status]),
        [
          ["verify_blocked", "ops", "rejected"],
          ["budget_breached", "ops", "delivered"],
        ],
      );

      // A runaway run alerts once, once more marked repeated, then only records, whatever the count.
      const runaway = (calls: number) =>
        raiseOperatorAlert({
          projectId,
          kind: "turn_runaway",
          subject: "run run-7",
          reason: `One turn made ${calls} tool calls (limit 400). Report only: the turn kept running.`,
          requestId: "req-1",
          runId: "run-7",
        });
      assert.deepStrictEqual(
        [yield* runaway(400), yield* runaway(800), yield* runaway(1_200)].map((alert) => [
          alert.delivery,
          alert.repeated,
        ]),
        [
          ["queued", false],
          ["queued", true],
          ["repeat_suppressed", true],
        ],
      );
    }).pipe(
      Effect.provide(
        PluginRegistry.layer.pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
      Effect.provideService(ProjectRolePort, roles.service),
      Effect.provideService(ConfigProvider.ConfigProvider, config),
    );
  },
);
