import { assert, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FACTORY_NOTIFICATIONS_PLUGIN,
  type PluginProjectBinding,
} from "@t3tools/contracts/factoryPlugins";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
import { runFactoryMigrations } from "../FactoryMigrations.ts";
import { runFactoryFeatureMigrations } from "../features/FeatureMigrations.ts";
import { runFactoryIdeationMigrations } from "../ideation/IdeationMigrations.ts";
import { runIntakeMigrations } from "../intake/core/IntakeMigrations.ts";
import { runWorkflowCompositionMigrations } from "../workflows/WorkflowCompositionMigrations.ts";
import { readOpenQuestions } from "../inbox/OpenQuestions.ts";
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
  plainTitle,
  readNotificationSummary,
  recordPolicy,
} from "./WorkflowNotifications.ts";
import {
  queueWaitAlerts,
  raiseOperatorAlert,
  readAlertChannel,
  readUndeliveredAlerts,
} from "./OperatorAlerts.ts";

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
        { id: "ops", format: "generic", appUrl: "missing" },
        { id: "slack", format: "slack", appUrl: "missing" },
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
      assert.deepStrictEqual(visible.notificationTargets, [
        { id: "ops", format: "generic", appUrl: "missing" },
      ]);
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

/** Alpha's builder waits for an answer and its other build for a check. Beta has the same two waits. */
const seedPersonWaits = Effect.fn("test.seedPersonWaits")(function* () {
  yield* runFactoryMigrations();
  yield* runIntakeMigrations();
  yield* runWorkflowCompositionMigrations();
  yield* runInterpreterMigrations();
  yield* runFactoryExecutionMigrations();
  yield* runFactorySteeringMigrations();
  yield* runFactoryFeatureMigrations();
  yield* runComplianceMigrations();
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE orchestration_v2_projection_runtime_requests(runtime_request_id TEXT, thread_id TEXT,
    kind TEXT, status TEXT, created_at TEXT, resolved_at TEXT, payload_json TEXT)`;
  yield* sql`CREATE INDEX requests_by_thread ON orchestration_v2_projection_runtime_requests(thread_id,status)`;
  yield* sql`CREATE INDEX requests_pending ON orchestration_v2_projection_runtime_requests(thread_id) WHERE status='pending'`;
  yield* sql`CREATE TABLE orchestration_v2_projection_turn_items(thread_id TEXT, type TEXT, status TEXT, updated_at TEXT, payload_json TEXT)`;
  yield* sql`CREATE TABLE orchestration_v2_projection_runs(run_id TEXT, thread_id TEXT, requested_at TEXT, completed_at TEXT, payload_json TEXT)`;
  yield* sql`CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY, aggregate_kind TEXT, stream_id TEXT, occurred_at TEXT, command_id TEXT, application_event_version INTEGER NOT NULL DEFAULT 1)`;
  yield* sql`CREATE INDEX idx_orchestration_events_agent_stream_sequence
    ON orchestration_events(stream_id, sequence)
    WHERE application_event_version = 2 AND aggregate_kind = 'thread'`;
  for (const project of ["alpha", "beta"]) {
    for (const run of ["asks", "checks"]) {
      const id = `${project}-${run}`;
      yield* sql`INSERT INTO factory_interpreter_runs(run_id,project_id,workflow_id,version,canonical_sha256,
        template_pins_json,node_ids_json,definition_snapshot_json,input_json,idempotency_key,status,
        current_node_id,completed_node_ids_json,execution_context_json,pinned_at_ms,started_at_ms,updated_at_ms)
        VALUES (${id},${project},'wf',1,${"a".repeat(64)},'[]','["build"]','{}','{}',${id},'running','build','[]','{}',1,1,1)`;
      yield* sql`INSERT INTO factory_execution_correlations(correlation_id,project_id,request_id,outer_run_id,
        interpreted_run_id,status,created_at_ms,updated_at_ms)
        VALUES (${id},${project},${`req-${id}`},${`outer-${id}`},${id},'running',1,1)`;
    }
    yield* sql`INSERT INTO factory_dispatch_outbox(dispatch_id,correlation_id,node_id,step_id,attempt_id,
      provider_family,model,status,project_id,request_id,thread_id,turn_id,created_at_ms,updated_at_ms)
      VALUES (${project},${`${project}-asks`},'build','step',${`${project}-asks:build`},'codex','m','dispatched',
        ${project},${`req-${project}-asks`},${`thread-${project}`},'turn',1,1)`;
    yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests VALUES
      (${`question-${project}`},${`thread-${project}`},'user_input','pending','2096-10-02T07:07:00.000Z',NULL,
        '{"questions":["the secret question"],"responseCapability":{"type":"live"}}')`;
    yield* sql`INSERT INTO factory_paused_checks(run_id,node_id,project_id,request_id,action_id,revision,attempt,
      reason,program,host_name,message,paused_at_ms,ends_at_ms)
      VALUES (${`${project}-checks`},'verify',${project},${`req-${project}-checks`},'action','rev',1,'tool_missing',
        'the-program','the-computer','the check output',1,${Date.parse("2096-10-09T14:30:00.000Z")})`;
  }
  return sql;
});

const setTitle = Effect.fn("test.setTitle")(function* (requestId: string, title: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO factory_work_items(work_item_id,project_id,source,incident_key,occurrence_key,trigger_kind,
    idempotency_key,redacted_summary,payload_digest_sha256,redacted_field_count,severity,first_seen_at_ms,
    last_seen_at_ms,occurrence_count,request_id,created_at_ms,updated_at_ms)
    VALUES (${requestId},'alpha','manual',${requestId},'first','manual',${requestId},${title},${"a".repeat(64)},0,
      'high',1,1,1,${requestId},1,1)`;
});

const targetsConfig = (targets: readonly object[]) =>
  ConfigProvider.fromUnknown({
    T3CODE_FACTORY_NOTIFICATION_TARGETS_JSON: JSON.stringify(
      targets.map((target) => ({ projectId, ...target })),
    ),
  });
const opsTarget = { id: "ops", format: "generic", url: "https://example.invalid/private" };
const slackTarget = {
  id: "slack",
  format: "slack",
  url: "https://hooks.slack.com/services/test",
  appUrl: "https://factory.example.invalid",
};

const personWaitTest = <E>(
  name: string,
  test: (
    dispatch: Effect.Effect<
      Record<string, any> | null,
      Effect.Error<ReturnType<typeof dispatchNext>>,
      SqlClient.SqlClient
    >,
    roles: ReturnType<typeof makeFakeProjectRoleStore>["service"],
  ) => Effect.Effect<void, E, SqlClient.SqlClient | PluginHostPort | ProjectRolePort>,
  targets: readonly object[] = [opsTarget, slackTarget],
) =>
  it.effect(name, () => {
    const roles = makeFakeProjectRoleStore();
    let body: string | undefined;
    const dispatch = Effect.suspend(() => {
      body = undefined;
      return dispatchNext((_url, text) => {
        body = text;
        return Effect.succeed({ status: 200 });
      });
    }).pipe(
      Effect.map(() => (body === undefined ? null : JSON.parse(body))),
      Effect.provideService(ProjectRolePort, roles.service),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2096-10-02T07:10:00.000Z"));
      yield* roles.service.setRole({ projectId, actorId, role: "owner" });
      yield* test(dispatch, roles.service);
    }).pipe(
      Effect.provide(
        PluginRegistry.layer.pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
      Effect.provideService(ProjectRolePort, roles.service),
      Effect.provideService(ConfigProvider.ConfigProvider, targetsConfig(targets)),
    );
  });

const waitingRule = (target: string) => ({ trigger: "waiting", target, enabled: true }) as const;

personWaitTest(
  "tells each destination of a waiting rule once about a question and a check that couldn't run",
  (dispatch) =>
    Effect.gen(function* () {
      const sql = yield* seedPersonWaits();
      yield* setTitle("req-alpha-asks", "Sort the wine list");
      const alerts = sql`SELECT project_id,kind,subject FROM factory_operator_alerts ORDER BY seq`;

      // A rule made before this trigger existed keeps sending only what it was made for.
      yield* installPolicy({ rules: [{ trigger: "blocked", target: "ops", enabled: true }] });
      yield* queueWaitAlerts();
      assert.isEmpty(yield* alerts);

      const refused = yield* Effect.flip(
        installPolicy({ rules: [{ ...waitingRule("ops"), nodeId: "build" }] }),
      );
      assert.include(String(refused), "covers the whole project");

      yield* installPolicy({ rules: [waitingRule("ops"), waitingRule("slack")] });
      yield* sql`INSERT INTO factory_steering_control_changes(mode,previous_mode,set_by,role,reason,set_at) VALUES ('freeze','open','owner','owner','test','now')`;
      yield* queueWaitAlerts();
      assert.isEmpty(yield* alerts);
      // What is still open when the freeze ends goes out then.
      yield* sql`INSERT INTO factory_steering_control_changes(mode,previous_mode,set_by,role,reason,set_at) VALUES ('open','freeze','owner','owner','test','now')`;
      yield* queueWaitAlerts();
      yield* queueWaitAlerts();
      assert.deepStrictEqual((yield* alerts) as unknown, [
        { project_id: "alpha", kind: "question_asked", subject: "question-alpha" },
        { project_id: "alpha", kind: "check_paused", subject: "alpha-checks:verify" },
      ]);

      const sent = [yield* dispatch, yield* dispatch, yield* dispatch, yield* dispatch];
      assert.isNull(yield* dispatch);
      assert.deepStrictEqual(sent[0]?.alert, {
        kind: "question_asked",
        subject: "Sort the wine list",
        reason:
          "Answer by 2 Oct 2096, 07:37 UTC. After that the question closes, and the build stops if it still waits for the answer. Starting it again costs another turn.",
        dueAtMs: Date.parse("2096-10-02T07:37:00.000Z"),
        dueAt: "2096-10-02T07:37:00.000Z",
        requestId: "req-alpha-asks",
        repeated: false,
        link: "/workflows?factoryProject=alpha&section=run&request=req-alpha-asks",
      });
      assert.deepStrictEqual(sent[2]?.alert, {
        kind: "check_paused",
        subject: "req-alpha-checks",
        reason: "Run the check again by 9 Oct 2096, 14:30 UTC or the build ends.",
        dueAtMs: Date.parse("2096-10-09T14:30:00.000Z"),
        dueAt: "2096-10-09T14:30:00.000Z",
        requestId: "req-alpha-checks",
        repeated: false,
        link: "/workflows?factoryProject=alpha&section=run&request=req-alpha-checks",
      });
      assert.deepStrictEqual(
        sent[1]?.blocks.map((block: any) => block.text.text),
        [
          "Factory · The agent asked a question\nSort the wine list · alpha",
          "Answer by <!date^4000001820^{time} {date_short_pretty}|2 Oct 2096, 07:37 UTC>. After that the question closes, and the build stops if it still waits for the answer. Starting it again costs another turn.",
          "<https://factory.example.invalid/workflows?factoryProject=alpha&amp;section=run&amp;request=req-alpha-asks|Open the request>",
        ],
      );
      assert.notMatch(
        JSON.stringify(sent),
        /secret question|the-program|the-computer|check output/,
      );

      // Pressed, and it could not run again: the same wait.
      yield* sql`UPDATE factory_paused_checks SET paused_at_ms=9,presses=1,attempt=2`;
      yield* queueWaitAlerts();
      assert.lengthOf(yield* alerts, 2);
      assert.deepStrictEqual(yield* readAlertChannel(sql, projectId), {
        configured: false,
        undeliveredAlerts: 0,
      });
    }),
);

interface ReminderCase {
  readonly name: string;
  /** What happens at these minutes past seven, before that pass looks and sends. */
  readonly events?: Readonly<
    Record<number, "answer" | "freeze" | "open" | "rule on" | "rule off" | "answer after the look">
  >;
  /** What the receiver replies, in order; then always 200. */
  readonly replies?: readonly (200 | 404 | 429 | "lost")[];
  readonly retryAfter?: string;
  readonly sent: readonly string[];
}
const inTime = ["07:10 question_asked", "07:27 question_reminder"];
const reminderCases: readonly ReminderCase[] = [
  { name: "nobody answers", sent: inTime },
  { name: "answered before", events: { 20: "answer" }, sent: ["07:10 question_asked"] },
  {
    name: "answered between due and sent",
    events: { 27: "answer after the look" },
    sent: ["07:10 question_asked"],
  },
  {
    name: "first alert sent at the second try",
    replies: [429],
    sent: ["07:10 question_asked", "07:11 question_asked", "07:27 question_reminder"],
  },
  {
    name: "first alert held back by the receiver until after the reminder time",
    replies: [429],
    retryAfter: "1200",
    sent: ["07:10 question_asked", "07:30 question_asked"],
  },
  { name: "first alert refused", replies: [404], sent: inTime },
  { name: "first alert unconfirmed", replies: ["lost"], sent: inTime },
  {
    name: "reminder sent at the second try",
    replies: [200, 429],
    sent: [...inTime, "07:28 question_reminder"],
  },
  { name: "reminder refused", replies: [200, 404], sent: inTime },
  { name: "reminder unconfirmed", replies: [200, "lost"], sent: inTime },
  {
    name: "a freeze before the reminder time",
    events: { 10: "freeze", 20: "open" },
    sent: ["07:20 question_asked", "07:27 question_reminder"],
  },
  {
    name: "a freeze that held back the first alert too",
    events: { 10: "freeze", 28: "open" },
    sent: ["07:28 question_asked"],
  },
  {
    name: "a freeze over the reminder time",
    events: { 25: "freeze", 30: "open" },
    sent: ["07:10 question_asked", "07:30 question_reminder"],
  },
  {
    name: "a freeze until it is too late to answer",
    events: { 25: "freeze", 36: "open" },
    sent: ["07:10 question_asked"],
  },
  { name: "the rule is switched off", events: { 20: "rule off" }, sent: ["07:10 question_asked"] },
  {
    name: "the rule is added late",
    events: { 10: "rule off", 30: "rule on" },
    sent: ["07:30 question_asked"],
  },
];
for (const { name, events = {}, replies = [], retryAfter, sent: expected } of reminderCases)
  personWaitTest(`reminds once, ten minutes before a question closes: ${name}`, () =>
    Effect.gen(function* () {
      const sql = yield* seedPersonWaits();
      yield* sql`UPDATE factory_paused_checks SET paused_at_ms=NULL`;
      yield* installPolicy({ rules: [waitingRule("ops")] });
      const sent: string[] = [];
      const reminderKeys = new Set<string>();
      const left = [...replies];
      const setMode = (mode: "freeze" | "open") =>
        sql`INSERT INTO factory_steering_control_changes(mode,previous_mode,set_by,role,reason,set_at)
            VALUES (${mode},'open','owner','owner','test','now')`;
      const answer = sql`UPDATE orchestration_v2_projection_runtime_requests SET status='resolved'`;
      const twice = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.all([effect, effect], { concurrency: "unbounded" });
      for (let minute = 10; minute < 40; minute++) {
        yield* TestClock.setTime(Date.parse(`2096-10-02T07:${minute}:00.000Z`));
        const event = events[minute];
        if (event === "answer") yield* answer;
        if (event === "freeze" || event === "open") yield* setMode(event);
        if (event === "rule on" || event === "rule off")
          yield* installPolicy({
            rules: [
              event === "rule on" ? waitingRule("ops") : { ...waitingRule("ops"), trigger: "done" },
            ],
          });
        yield* twice(queueWaitAlerts());
        if (event === "answer after the look") yield* answer;
        const send = Effect.fnUntraced(function* (_url: string, text: string, key: string) {
          const { alert } = JSON.parse(text);
          sent.push(`07:${minute} ${alert.kind}`);
          if (alert.kind === "question_reminder") reminderKeys.add(key);
          const status = left.shift() ?? 200;
          return status === "lost"
            ? yield* Effect.fail("unknown" as const)
            : { status, retryAfter };
        });
        yield* twice(dispatchNext(send));
        yield* twice(dispatchNext(send));
      }
      assert.deepStrictEqual(sent, expected);
      // A second try carries the first one's key, so a receiver can tell that it is the same.
      assert.isAtMost(reminderKeys.size, 1);
    }),
  );

personWaitTest(
  "says in a reminder until when to answer, and reminds nobody after a restart",
  (dispatch) =>
    Effect.gen(function* () {
      const sql = yield* seedPersonWaits();
      yield* sql`UPDATE factory_paused_checks SET paused_at_ms=NULL`;
      yield* setTitle("req-alpha-asks", "Sort the wine list");
      yield* installPolicy({ rules: [waitingRule("ops"), waitingRule("slack")] });
      yield* queueWaitAlerts();
      yield* dispatch;
      yield* dispatch;
      const at = (time: string) => Date.parse(`2096-10-02T${time}:00.000Z`);
      yield* TestClock.setTime(at("07:27"));
      yield* queueWaitAlerts();
      const sent = [yield* dispatch, yield* dispatch];
      assert.isNull(yield* dispatch);
      assert.deepStrictEqual(sent[0]?.alert, {
        kind: "question_reminder",
        subject: "Sort the wine list",
        reason:
          "Answer by 2 Oct 2096, 07:37 UTC. After that the question closes, and the build stops if it still waits for the answer. Starting it again costs another turn.",
        dueAtMs: at("07:37"),
        dueAt: "2096-10-02T07:37:00.000Z",
        requestId: "req-alpha-asks",
        repeated: false,
        link: "/workflows?factoryProject=alpha&section=run&request=req-alpha-asks",
      });
      assert.deepStrictEqual(
        sent[1]?.blocks.slice(0, 2).map((block: any) => block.text.text),
        [
          "Factory · Little time left to answer\nSort the wine list · alpha",
          "Answer by <!date^4000001820^{time} {date_short_pretty}|2 Oct 2096, 07:37 UTC>. After that the question closes, and the build stops if it still waits for the answer. Starting it again costs another turn.",
        ],
      );
      assert.notInclude(JSON.stringify(sent), "secret question");
      const remindAt = Effect.fnUntraced(function* (serverStartedAtMs: number) {
        return (yield* readOpenQuestions(sql, serverStartedAtMs, ["alpha"]))[0]?.remindAtMs;
      });
      assert.strictEqual(yield* remindAt(at("07:06")), at("07:27"));
      assert.isNull(yield* remindAt(at("07:08")));
    }),
);

personWaitTest("drops an alert when a person acted before it was sent", (dispatch) =>
  Effect.gen(function* () {
    const sql = yield* seedPersonWaits();
    yield* installPolicy({ rules: [waitingRule("ops")] });
    yield* queueWaitAlerts();
    yield* sql`UPDATE orchestration_v2_projection_runtime_requests SET status='resolved'`;
    yield* sql`UPDATE factory_paused_checks SET paused_at_ms=NULL,presses=1`;
    assert.isNull(yield* dispatch);
    assert.isNull(yield* dispatch);
    const { notificationReceipts } = yield* readNotificationSummary(sql, projectId);
    assert.deepStrictEqual(
      notificationReceipts.map((receipt) => receipt.status),
      ["run_advanced", "run_advanced"],
    );
    assert.strictEqual((yield* readAlertChannel(sql, projectId)).undeliveredAlerts, 0);
  }),
);

personWaitTest("shows a title from outside as plain text in Slack", (dispatch) =>
  Effect.gen(function* () {
    const sql = yield* seedPersonWaits();
    yield* sql`UPDATE factory_paused_checks SET paused_at_ms=NULL`;
    // A ticket of a feature has no card of its own, so it shows the feature's title.
    yield* sql`INSERT INTO factory_feature_runs(feature_id,project_id,request_id,plan_json,active_run_id,base_sha,selected)
      VALUES ('feature','alpha','feature-root','[]','feature-run','base',1)`;
    yield* sql`INSERT INTO factory_feature_children(child_key,feature_id,project_id,ticket_id,revision,ordinal,
      request_id,workflow_name,ticket_digest,depends_on_json,content_json,status,run_id,created_at_ms,updated_at_ms)
      VALUES ('child','feature','alpha','one',1,0,'req-alpha-asks','build',${"a".repeat(64)},'[]','{}','dispatched','outer',1,1)`;
    const hostile = "<!channel> <@U123> <https://evil.invalid|Open> & @here \u202Egnp\u200B\u0007";
    yield* setTitle("feature-root", `[web] ${hostile}\r\nA second line`);
    // The person's own first words name the request in Anduril and never leave with an alert.
    yield* runFactoryIdeationMigrations();
    for (const request of ["feature-root", "req-alpha-asks"]) {
      yield* sql`INSERT INTO factory_ideation_sessions
        (session_id,project_id,request_id,stage,intent_revision,created_at_ms,updated_at_ms)
        VALUES (${request},'alpha',${request},'ready_for_build',0,1,1)`;
      yield* sql`INSERT INTO factory_ideation_questions
        (question_id,session_id,stage,text,audience,why_it_matters,created_at_ms,updated_at_ms)
        VALUES ('visible-web-0',${request},'discuss','Which words?','product','Own first words',1,1)`;
    }
    yield* installPolicy({ rules: [waitingRule("slack"), waitingRule("ops")] });
    yield* queueWaitAlerts();
    const slack = yield* dispatch;
    assert.deepStrictEqual(slack, {
      text: "Factory · The agent asked a question · alpha · Answer by 2 Oct 2096, 07:37 UTC. After that the question closes, and the build stops if it still waits for the answer. Starting it again costs another turn. · https://factory.example.invalid/workflows?factoryProject=alpha&amp;section=run&amp;request=req-alpha-asks",
      mrkdwn: false,
      unfurl_links: false,
      unfurl_media: false,
      blocks: [
        {
          type: "section",
          text: {
            type: "plain_text",
            emoji: false,
            text: "Factory · The agent asked a question\n‹!channel› ‹@U123› ‹https://evil.invalid|Open› ＆ @here gnp · alpha",
          },
        },
        {
          type: "section",
          text: {
            type: "mrkdwn",
            verbatim: true,
            text: "Answer by <!date^4000001820^{time} {date_short_pretty}|2 Oct 2096, 07:37 UTC>. After that the question closes, and the build stops if it still waits for the answer. Starting it again costs another turn.",
          },
        },
        {
          type: "section",
          text: {
            type: "mrkdwn",
            verbatim: true,
            text: "<https://factory.example.invalid/workflows?factoryProject=alpha&amp;section=run&amp;request=req-alpha-asks|Open the request>",
          },
        },
      ],
    });
    assert.strictEqual(
      (yield* dispatch)?.alert.subject,
      "<!channel> <@U123> <https://evil.invalid|Open> & @here gnp",
    );
    assert.strictEqual(plainTitle("é".repeat(120)), "é".repeat(120));
    assert.strictEqual(plainTitle("😀".repeat(121)), `${"😀".repeat(119)}…`);
    assert.strictEqual(plainTitle("a\u034Fb\u3164 c"), "ab c");
    assert.strictEqual(plainTitle("\u3164\u115F\u2800\u0301"), "");
  }),
);

const appUrls = {
  good: "https://factory.example.invalid:8443/",
  http: "http://factory.example.invalid",
  user: "https://user@factory.example.invalid",
  token: "https://factory.example.invalid/?token=1",
  query: "https://factory.example.invalid/?",
  fragment: "https://factory.example.invalid/#pair",
  path: "https://factory.example.invalid/app",
  other: 7,
};
personWaitTest(
  "links only to a plain https appUrl, and still sends without one",
  (dispatch) =>
    Effect.gen(function* () {
      const sql = yield* seedPersonWaits();
      yield* installPolicy({ rules: [waitingRule("good"), waitingRule("path")] });
      yield* queueWaitAlerts();
      const path = "/workflows?factoryProject=alpha&section=run&request=req-alpha-asks";
      assert.strictEqual(
        (yield* dispatch)?.alert.link,
        `https://factory.example.invalid:8443${path}`,
      );
      assert.strictEqual((yield* dispatch)?.alert.link, path);
      assert.deepStrictEqual((yield* readNotificationSummary(sql, projectId)).notificationTargets, [
        { id: "none", format: "generic", appUrl: "missing" },
        { id: "good", format: "generic", appUrl: "set" },
        ...Object.keys(appUrls)
          .slice(1)
          .map((id) => ({ id, format: "generic", appUrl: "invalid" })),
      ]);
    }),
  [
    { id: "none", format: "generic", url: "https://example.invalid/none" },
    ...Object.entries(appUrls).map(([id, appUrl]) => ({
      id,
      format: "generic",
      url: `https://example.invalid/${id}`,
      appUrl,
    })),
  ],
);

personWaitTest("looks for waits through indexes, only in projects with a waiting rule", () =>
  Effect.gen(function* () {
    const sql = yield* seedPersonWaits();
    const plans: string[] = [];
    const look = Effect.gen(function* () {
      const statements: Statement.Statement<unknown>[] = [];
      yield* queueWaitAlerts().pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          statements.push(statement);
          return Effect.succeed(statement);
        }),
      );
      plans.length = 0;
      for (const statement of statements) {
        const [text] = statement.compile();
        if (!/FROM factory_(dispatch|interpreter|plugin)/.test(text)) continue;
        const rows = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN ${statement}`;
        plans.push(...rows.map((row) => row.detail));
      }
    });
    yield* installPolicy({ rules: [{ trigger: "blocked", target: "ops", enabled: true }] });
    yield* look;
    assert.isFalse(plans.some((plan) => /factory_paused_checks|dispatch_pending/.test(plan)));
    yield* installPolicy({ rules: [waitingRule("ops")] });
    yield* look;
    const read = plans.join("\n");
    assert.match(read, /factory_dispatch_pending_by_project \(project_id=/);
    assert.match(read, /factory_interpreter_runs_by_status \(status=/);
    assert.match(read, /SEARCH p USING PRIMARY KEY \(run_id=/);
    assert.notMatch(read, /SCAN (d|r|p|c)\b/);
  }),
);

personWaitTest(
  "sends what still waits to every destination that has not had it, and to no other",
  (dispatch, roles) =>
    Effect.gen(function* () {
      const sql = yield* seedPersonWaits();
      const ops = targetsConfig([opsTarget]);
      const without = targetsConfig([]);
      const using = (config: ConfigProvider.ConfigProvider) =>
        Effect.provideService(ConfigProvider.ConfigProvider, config);
      const undelivered = Effect.map(readAlertChannel(sql, projectId), (c) => c.undeliveredAlerts);
      const sentKinds = Effect.gen(function* () {
        const kinds: string[] = [];
        for (let body = yield* dispatch; body; body = yield* dispatch)
          kinds.push(body.alert?.kind ?? "slack");
        return kinds;
      });
      const both = ["question_asked", "check_paused"];

      // No destination works at first. Two equal rules are one message.
      yield* installPolicy({ rules: [waitingRule("ops"), waitingRule("ops")] });
      yield* queueWaitAlerts().pipe(using(without));
      yield* queueWaitAlerts().pipe(using(without));
      assert.strictEqual(yield* undelivered, 2);
      yield* queueWaitAlerts();
      assert.strictEqual(yield* undelivered, 0);
      assert.deepStrictEqual(yield* readUndeliveredAlerts(sql, 0), []);

      // It goes away while the messages are queued, and comes back.
      assert.isNull(yield* dispatch.pipe(using(without)));
      assert.isNull(yield* dispatch.pipe(using(without)));
      assert.strictEqual(yield* undelivered, 2);

      // The rule's owner has no access: held once, not again at every search.
      yield* roles.revokeRole({ projectId, actorId });
      yield* queueWaitAlerts();
      assert.isEmpty(yield* sentKinds);
      assert.strictEqual(yield* undelivered, 2);
      yield* roles.setRole({ projectId, actorId, role: "owner" });

      // Saving the rules cancels what is queued.
      yield* queueWaitAlerts();
      yield* installPolicy({ rules: [waitingRule("ops")] });
      assert.isNull(yield* dispatch);
      yield* queueWaitAlerts().pipe(using(ops));
      assert.deepStrictEqual(yield* sentKinds, both);

      // Only the new destination hears of them, also after a check ran again and could not.
      yield* TestClock.adjust("2 minutes");
      yield* installPolicy({ rules: [waitingRule("ops"), waitingRule("slack")] });
      yield* queueWaitAlerts();
      assert.deepStrictEqual(yield* sentKinds, ["slack", "slack"]);
      yield* sql`UPDATE factory_paused_checks SET paused_at_ms=9,presses=1,attempt=2`;
      yield* TestClock.adjust("2 minutes");
      yield* queueWaitAlerts();
      assert.isEmpty(yield* sentKinds);
      const [rows] = yield* sql`SELECT COUNT(*) AS alerts FROM factory_operator_alerts`;
      assert.strictEqual(rows?.alerts, 2);
    }),
);

personWaitTest("sends nothing about a wait whose time is up", (dispatch) =>
  Effect.gen(function* () {
    const sql = yield* seedPersonWaits();
    yield* installPolicy({ rules: [waitingRule("ops")] });
    yield* queueWaitAlerts();
    yield* TestClock.setTime(Date.parse("2096-10-02T07:37:00.000Z"));
    assert.isNull(yield* dispatch);
    assert.strictEqual((yield* dispatch)?.alert.kind, "check_paused");
    yield* installPolicy({ rules: [waitingRule("ops"), waitingRule("slack")] });
    yield* TestClock.setTime(Date.parse("2096-10-09T14:30:00.000Z"));
    yield* queueWaitAlerts();
    assert.isEmpty(yield* sql`SELECT 1 FROM factory_notification_events WHERE target='slack'`);
  }),
);

personWaitTest(
  "keeps sending for other projects while one can't be read, and without a title that can't be read",
  (dispatch, roles) =>
    Effect.gen(function* () {
      const sql = yield* seedPersonWaits();
      const beta = ProjectId.make("beta");
      yield* roles.setRole({ projectId: beta, actorId, role: "owner" });
      yield* setTitle("req-alpha-asks", "Sort the wine list");
      yield* sql`ALTER TABLE factory_work_items RENAME COLUMN redacted_summary TO gone`;
      const setAlphaQuestion = (json: string) =>
        sql`UPDATE orchestration_v2_projection_runtime_requests SET payload_json=${json} WHERE thread_id='thread-alpha'`;
      yield* installPolicy({ rules: [waitingRule("ops")] });
      yield* queueWaitAlerts();

      yield* setAlphaQuestion("{");
      yield* installPolicy({ rules: [waitingRule("beta-ops")] }, beta);
      yield* queueWaitAlerts();
      const requests: (string | undefined)[] = [];
      for (let turn = 0; turn < 4; turn++) requests.push((yield* dispatch)?.alert.requestId);
      assert.deepStrictEqual(requests, [undefined, undefined, "req-beta-asks", "req-beta-checks"]);

      yield* setAlphaQuestion("{}");
      yield* queueWaitAlerts();
      assert.strictEqual((yield* dispatch)?.alert.subject, "req-alpha-asks");
      assert.strictEqual((yield* dispatch)?.alert.subject, "req-alpha-checks");
      assert.isEmpty(
        yield* sql`SELECT 1 FROM factory_notification_events WHERE state!='delivered'`,
      );
    }),
  [opsTarget, { ...opsTarget, projectId: "beta", id: "beta-ops" }],
);
