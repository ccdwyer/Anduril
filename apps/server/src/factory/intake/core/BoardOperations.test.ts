import { QueueClient } from "../../distributed/QueueClient.ts";
import { runFleetMigrations } from "../../fleet/registry/FleetMigrations.ts";
import { liveFeatureProgress } from "../../features/FeatureRecovery.ts";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryAttemptId, FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import { createIntakeWorkflow } from "@t3tools/contracts/factoryAuthoring";
import { lookSentence } from "@t3tools/contracts/factoryIdeation";
import { IntakeOutboxId, WorkItemId } from "@t3tools/contracts/factoryIntake";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import type * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Statement from "effect/sql/Statement";
import * as SqlClient from "effect/sql/SqlClient";
import { makeFakeWorkflowDefinitionStore } from "../../authoring/fakes/FakeAuthoringPorts.ts";
import { sha256Hex } from "../../authoring/registry/CanonicalSerializer.ts";
import { runFactoryEvidenceMigrations } from "../../evidence/EvidenceMigrations.ts";
import { runFactoryIdeationMigrations } from "../../ideation/IdeationMigrations.ts";
import { runFactoryFeatureMigrations } from "../../features/FeatureMigrations.ts";
import * as FactoryCoordinator from "../../FactoryCoordinator.ts";
import { runFactoryMigrations } from "../../FactoryMigrations.ts";
import { IntakeStorePort } from "./IntakeStorePort.ts";
import { runFactoryExecutionMigrations } from "../../execution/ExecutionMigrations.ts";
import { LOCAL_COORDINATOR_PAUSED } from "../../execution/LocalCoordinatorWorker.ts";
import { runInterpreterMigrations } from "../../interpreter/InterpreterMigrations.ts";
import { runComplianceMigrations } from "../../ops/audit/ComplianceMigrations.ts";
import { runOrgPolicyMigrations } from "../../org/policies/OrgPolicyMigrations.ts";
import { runRolesMigrations } from "../../roles/RolesMigrations.ts";
import { runFactorySteeringMigrations } from "../../steering/SteeringMigrations.ts";
import { runWorkflowCompositionMigrations } from "../../workflows/WorkflowCompositionMigrations.ts";
import { readBoardOperations as snapshot } from "./BoardOperations.ts";
import { readBoardOperations } from "./BoardOperations.testSupport.ts";
import { runIntakeMigrations } from "./IntakeMigrations.ts";
import * as IntakeStore from "./IntakeStore.ts";
import { ANSWER_LIMIT_MS } from "../../execution/TurnTimeLimit.ts";

it.effect("counts only the current verified release card and removes its owner on correction", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runFactoryMigrations();
    yield* runIntakeMigrations();
    yield* runWorkflowCompositionMigrations();
    yield* runInterpreterMigrations();
    yield* runFactoryExecutionMigrations();
    yield* runFactorySteeringMigrations();
    yield* runOrgPolicyMigrations();
    yield* sql`CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT, project_id TEXT, payload_json TEXT, deleted_at TEXT)`;
    yield* sql`INSERT INTO factory_requests(request_id,created_at) VALUES ('root',1)`;
    yield* sql`INSERT INTO factory_work_items(work_item_id,project_id,source,incident_key,occurrence_key,trigger_kind,
      idempotency_key,redacted_summary,payload_digest_sha256,redacted_field_count,severity,first_seen_at_ms,
      last_seen_at_ms,occurrence_count,workflow_run_id,request_id,created_at_ms,updated_at_ms)
      VALUES ('ticket','alpha','manual','incident','first','manual','key','summary',${"a".repeat(64)},0,'high',1,1,1,'outer','root',1,1)`;
    yield* sql`INSERT INTO factory_execution_correlations(correlation_id,project_id,request_id,pm_thread_id,outer_run_id,
      interpreted_run_id,status,created_at_ms,updated_at_ms) VALUES ('corr','alpha','root','root','outer','run','running',1,1)`;
    yield* sql`INSERT INTO factory_candidate_manifests(candidate_id,correlation_id,project_id,request_id,run_id,step_id,
      attempt_id,worker_id,lease_id,lease_fence,base_sha,head_sha,branch_name,workspace_path,build_id,build_digest,
      changed_paths_json,status,created_at_ms) VALUES ('id','corr','alpha','root','run','step','run:build','worker','lease',
      1,'base','head','branch','path','build','digest','[]','committed',10)`;
    for (const run of ["old", "run"]) {
      const decisionId = `gate:${run}:review:release`;
      const card = {
        decisionId,
        projectId: "alpha",
        requestId: "root",
        sourceThreadId: "root",
        stepId: "step:review",
        owner: run,
        binding: { intentRevision: 0, headRevision: "head", build: "build" },
      };
      yield* sql`INSERT INTO factory_steering_decisions(decision_id,request_id,card_json,state,opened_at)
        VALUES (${decisionId},'root',${JSON.stringify(card)},'open','2026-12-11')`;
    }
    const projectId = ProjectId.make("alpha");
    const item = { projectId, workItemId: WorkItemId.make("ticket") };
    yield* runRolesMigrations();
    yield* sql`INSERT INTO factory_request_project_map VALUES ('root','alpha',1)`;
    const approvalRoles = [
      [projectId, "owner"],
      [projectId, ""],
    ] as const;
    const board = readBoardOperations(sql, projectId, [item], undefined, approvalRoles);
    assert.deepEqual(
      yield* readBoardOperations(sql, projectId, [{ ...item, projectId: ProjectId.make("beta") }]),
      [],
    );
    assert.strictEqual((yield* board)[0]?.pendingApprovals, 0);
    yield* sql`INSERT INTO factory_dispatch_outbox(dispatch_id,correlation_id,node_id,step_id,attempt_id,
      provider_family,model,status,project_id,request_id,debit_pending,settled_at_ms,created_at_ms,updated_at_ms)
      VALUES('charge','corr','build','step','run:build','codex','m','completed','alpha','root',1,1,1,1),
        ('other','corr','build','step','run:build:repair','codex','m','completed','beta','root',1,1,1,1),
        ('prior','corr','build','step','prior:build','codex','m','completed','alpha','root',1,1,1,1)`;
    assert.strictEqual((yield* board)[0]?.pendingCharges, 1);
    assert.isNull((yield* board)[0]?.spendUsd);
    yield* sql`UPDATE factory_dispatch_outbox SET input_digest='metered',pricing_source='tariff_estimate',
      cost_usd=1.25,debit_pending=(dispatch_id!='other')`;
    assert.strictEqual((yield* board)[0]?.estimatedCharges, 0);
    yield* sql`UPDATE factory_dispatch_outbox SET debit_pending=0 WHERE dispatch_id='charge'`;
    yield* sql`INSERT INTO factory_org_budget_events(budget_id,scope_kind,project_id,request_id,event_kind,cost_usd_delta,recorded_at_ms)
      VALUES ('budget','request','alpha','root','usage_recorded',1.25,10),
        ('project','project','alpha','root','usage_recorded',1.25,10),
        ('foreign','request','beta','root','usage_recorded',7,10),
        ('other','request','alpha','other','usage_recorded',9,10)`;
    assert.deepInclude((yield* board)[0], { spendUsd: 1.25, capUsd: null, estimatedCharges: 1 });
    yield* sql`INSERT INTO factory_org_request_budgets(request_id,budget_id,project_id,scope_id,
      max_cost_usd,spent_cost_usd,updated_at_ms) VALUES ('root','budget','alpha','scope',5,1.25,1)`;
    assert.deepInclude((yield* board)[0], { spendUsd: 1.25, capUsd: 5 });
    assert.strictEqual((yield* board)[0]?.pendingCharges, 0);
    assert.strictEqual((yield* board)[0]?.estimatedCharges, 1);
    yield* sql`UPDATE factory_dispatch_outbox SET pricing_source='provider_reported' WHERE dispatch_id='charge'`;
    assert.strictEqual((yield* board)[0]?.estimatedCharges, 0);
    yield* sql`UPDATE factory_candidate_jobs SET status='verified'`;
    yield* sql`INSERT INTO factory_steering_decisions(decision_id,request_id,card_json,state,opened_at)
      SELECT 'unbound',request_id,json_set(card_json,'$.decisionId','unbound'),state,opened_at
      FROM factory_steering_decisions WHERE decision_id='gate:run:review:release'`;
    yield* sql`UPDATE factory_steering_decisions SET card_json=json_set(card_json,'$.permittedActions',json_array('approve','reject'))
      WHERE decision_id GLOB 'gate:*'`;
    assert.strictEqual((yield* board)[0]?.pendingApprovals, 0);
    yield* sql`INSERT INTO factory_interpreter_runs(run_id,project_id,workflow_id,version,canonical_sha256,
      template_pins_json,node_ids_json,definition_snapshot_json,input_json,idempotency_key,status,
      current_node_id,completed_node_ids_json,execution_context_json,pending_decision_id,pinned_at_ms,started_at_ms,updated_at_ms)
      VALUES ('run','alpha','build',1,${"a".repeat(64)},'[]','["review"]','{}','{}','key',
        'waiting_approval','review','[]','{}','gate:run:review:release',1,1,1)`;
    const current = (yield* board)[0];
    assert.strictEqual(current?.pendingApprovals, 1);
    assert.strictEqual(current?.approver, "run");
    assert.isUndefined(current?.buildNotice);
    yield* runFleetMigrations();
    yield* sql`INSERT INTO factory_fleet_workers(worker_id,host_name,os,labels_json,allowed_project_ids_json,capabilities_json,interactive_slots_total,headless_slots_total,status,isolation_mode,enrolled_at_ms)
      VALUES ('worker:1','Studio','macos','{}','["alpha"]','[]',0,1,'active','os_user_and_exclusive_slot',1)`;
    yield* sql`INSERT INTO factory_distributed_jobs(job_id,project_id,request_id,run_id,step_id,action_id,content_sha256,revision,capability,version,timeout_ms,state,worker_id,deadline_ms,ok,output_sha256,created_at_ms,updated_at_ms)
      VALUES ('old','alpha','root','prior','review','lint','hash','rev','node',1,30000,'indeterminate','worker:1',30000,NULL,NULL,1,1),
      ('b','alpha','root','corr','charge','build.codex','hash','rev','node',1,30000,'passed','worker:1',30000,1,'hash',1,1),
      ('c','alpha','root','run','review','lint','hash','rev','node',1,30000,'passed','worker:1',30000,1,'hash',1,1)`;
    assert.deepEqual((yield* board)[0]?.buildNotice, ["locations", "Studio", ["Studio"]]);
    const warnings: string[] = [];
    let query: Effect.Effect<readonly unknown[], SqlError.SqlError> =
      sql`SELECT * FROM missing_queue_table`;
    const queue = new Proxy(sql, { apply: () => query });
    const emptyBoard = snapshot(sql, projectId, []).pipe(
      Effect.map(({ operations, queueUnavailable }) => ({ operations, queueUnavailable })),
      Effect.provideService(QueueClient, queue),
    );
    assert.deepEqual(yield* emptyBoard, { operations: [], queueUnavailable: "unreachable" });
    const withQueue = board.pipe(
      Effect.provideService(QueueClient, queue),
      Effect.provide(
        Logger.layer([Logger.make(({ message }) => void warnings.push(String(message)))]),
      ),
    );
    assert.deepEqual(yield* withQueue, [current]);
    assert.deepEqual(yield* withQueue, [current]);
    assert.lengthOf(warnings, 1);
    query = Effect.succeed([{ owned: false }]);
    assert.strictEqual((yield* emptyBoard).queueUnavailable, "restart");
    query = Effect.succeed([{ owned: true }]);
    assert.deepEqual(yield* emptyBoard, { operations: [], queueUnavailable: undefined });
    query = Effect.succeed([]);
    assert.deepEqual(yield* withQueue, [current]);
    query = Effect.interrupt;
    assert.isTrue(Exit.hasInterrupts(yield* Effect.exit(withQueue)));
    assert.lengthOf(warnings, 1);
    query = Effect.never;
    yield* Effect.gen(function* () {
      const hanging = yield* withQueue.pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      assert.deepEqual(yield* Fiber.join(hanging), [current]);
    }).pipe(Effect.provide(TestClock.layer()));
    assert.lengthOf(warnings, 2);
    yield* sql`UPDATE factory_interpreter_runs SET status='running'`;
    yield* sql`UPDATE factory_distributed_jobs SET state='running',lease_digest='digest',lease_until_ms=30000,ok=NULL,output_sha256=NULL WHERE job_id='c'`;
    assert.deepEqual((yield* board)[0]?.buildNotice, ["remote_check", "Studio", 1, true]);
    yield* sql`UPDATE factory_distributed_jobs SET updated_at_ms=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE job_id='c'`;
    assert.strictEqual((yield* board)[0]?.buildNotice?.[3], false);
    yield* sql`UPDATE factory_interpreter_runs SET status='failed'`;
    yield* sql`UPDATE factory_distributed_jobs SET state='indeterminate' WHERE job_id='c'`;
    assert.strictEqual((yield* board)[0]?.buildNotice, "remote_unknown");
    yield* sql`UPDATE factory_distributed_jobs SET indeterminate_reason='snapshot_missing' WHERE job_id='c'`;
    assert.notStrictEqual((yield* board)[0]?.buildNotice, "remote_unknown");
    yield* sql`UPDATE factory_distributed_jobs SET indeterminate_reason=NULL,check_not_run_reason='check_changed' WHERE job_id='c'`;
    assert.notStrictEqual((yield* board)[0]?.buildNotice, "remote_unknown");
    yield* sql`DELETE FROM factory_distributed_jobs`;
    yield* sql`UPDATE factory_interpreter_runs SET status='waiting_approval'`;
    yield* runFactoryEvidenceMigrations();
    yield* sql`INSERT INTO factory_evidence_criteria(criterion_id,request_id,intent_revision,platform,
      title,expectation_text,text_sha256,scope_step_ids_json,created_at_ms)
      VALUES('c-1','root',0,'web','Button',${lookSentence + "The button is green"},${"a".repeat(64)},'["build"]',1)`;
    assert.isUndefined((yield* board)[0]?.personLook);
    yield* sql`UPDATE factory_candidate_jobs SET status='project_checks_passed'`;
    assert.deepEqual((yield* board)[0]?.personLook, {});
    yield* sql`INSERT INTO factory_project_judgments VALUES ('gate:run:review:release','id','alice',1,'["crit:other"]')`;
    assert.deepEqual((yield* board)[0]?.personLook, {}, "A tick for other sentences named a judge");
    yield* sql`UPDATE factory_project_judgments SET criteria='["c-1"]'`;
    assert.deepEqual((yield* board)[0]?.personLook, { judgedBy: "alice" });
    yield* sql`UPDATE factory_candidate_jobs SET status='verified'`;
    yield* sql`DELETE FROM factory_evidence_criteria`;
    yield* sql`DELETE FROM factory_project_judgments`;
    yield* sql`INSERT INTO factory_project_principals(actor_id,subject,display_name,updated_at_ms)
      VALUES ('bob','subject-bob','Bob',1)`;
    yield* sql`INSERT INTO factory_project_memberships(project_id,actor_id,role,updated_at_ms)
      VALUES ('alpha','alice','owner',1),('alpha','bob','developer',1),('beta','bob','owner',1)`;
    yield* sql`INSERT INTO factory_collab_shared(project,request,assignee)
      VALUES ('alpha','root','bob'),('beta','root','foreign')`;
    const inbox = readBoardOperations(
      sql,
      undefined,
      [item],
      SteeringAuthorId.make("alice"),
      approvalRoles,
    );
    const assigned = (yield* inbox)[0];
    assert.strictEqual(assigned?.assignee, "Bob");
    assert.strictEqual(assigned?.approver, "run");
    for (const change of [
      { base_sha: "another-base" },
      { workspace_path: "another-checkout" },
      { pr_branch: "another-branch" },
    ]) {
      yield* sql`UPDATE factory_execution_correlations SET ${sql.update(change)}`;
      for (const view of [board, inbox]) {
        const [stale] = yield* view;
        assert.strictEqual(stale?.verification, "superseded");
        assert.strictEqual(stale?.pendingApprovals, 0);
        assert.isNull(stale?.approver);
      }
      yield* sql`UPDATE factory_execution_correlations SET base_sha='base',workspace_path='path',pr_branch='branch'`;
    }
    assert.strictEqual((yield* board)[0]?.pendingApprovals, 1);
    yield* sql`UPDATE factory_execution_correlations SET base_sha=NULL,workspace_path=NULL,pr_branch=NULL`;
    yield* sql`INSERT INTO factory_intake_outbox(outbox_id,work_item_id,project_id,idempotency_key,
      workflow_name,workflow_version,payload_json,status,dispatched_run_id,created_at_ms,updated_at_ms)
      VALUES ('submitted','ticket','alpha','key','build',1,'{}','dispatched','outer',1,1)`;
    assert.isUndefined((yield* board)[0]?.revising);
    yield* sql`UPDATE factory_intake_outbox SET payload_json='{"reviewCorrection":{"version":2}}'`;
    assert.isTrue((yield* board)[0]?.revising);
    yield* sql`UPDATE factory_intake_outbox SET payload_json=json_set('{}','$.reviewCorrection',json_object('version',${2}))`;
    assert.isTrue((yield* board)[0]?.revising);
    yield* sql`UPDATE factory_intake_outbox SET payload_json='{}'`;
    yield* sql`INSERT INTO factory_ingest_quarantine(failed_sequence,project_id,request_id,since_ms)
      VALUES(3,'alpha','root',25)`;
    const [heldRun] = yield* inbox;
    assert.strictEqual(heldRun?.intake, "quarantined");
    assert.strictEqual(heldRun?.runId, "run");
    assert.isNull(heldRun?.settlementRevision);
    yield* sql`UPDATE factory_execution_correlations SET outer_run_id='newer'`;
    assert.strictEqual((yield* inbox)[0]?.execution, "superseded");
    assert.strictEqual((yield* inbox)[0]?.intake, "dispatched");
    yield* sql`UPDATE factory_execution_correlations SET outer_run_id='outer'`;
    yield* sql`UPDATE factory_ingest_quarantine SET released_at_ms=26, released_by='alice'`;
    assert.strictEqual((yield* inbox)[0]?.intake, "dispatched");
    assert.strictEqual((yield* inbox)[0]?.approver, "run");
    yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES
      ('root','alpha','{"lineage":{"rootThreadId":"root"}}',NULL)`;
    yield* sql`INSERT INTO factory_project_principals(actor_id,subject,display_name,updated_at_ms)
      VALUES ('alice','subject-alice','Alice',1)`;
    yield* sql`INSERT INTO factory_steering_commands(command_id,payload_json,request_id,author,kind,
      step_id,seen_attempt_id,expected_intent_revision,received_at,delivery_state)
      VALUES ('command','{}','root','bob','steer','build','a',0,'2026-12-11','blocked')`;
    yield* sql`INSERT INTO factory_steering_holds(hold_id,command_id,request_id,step_id,state,classification,
      created_at,escalation_level,escalation_recipient)
      VALUES ('hold','command','root','build','held','ambiguous','2026-12-11T13:10:00.123Z','author','bob')`;
    const author = readBoardOperations(sql, undefined, [item], SteeringAuthorId.make("bob")).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          T3CODE_FACTORY_STEERING_ESCALATION_AUTHOR_MS: "60000",
          T3CODE_FACTORY_STEERING_ESCALATION_OWNER_MS: "420000",
        }),
      ),
    );
    const since = Date.parse("2026-12-11T13:10:00.123Z");
    assert.strictEqual((yield* author)[0]?.holdSinceMs, since);
    assert.strictEqual((yield* author)[0]?.ownerEscalationDueAtMs, since + 420000);
    assert.isNull((yield* inbox)[0]?.holdSinceMs);
    yield* sql`UPDATE factory_steering_holds SET escalation_level='owner'`;
    assert.isNull((yield* author)[0]?.holdSinceMs);
    assert.strictEqual((yield* inbox)[0]?.holdSinceMs, since);
    assert.isNull((yield* inbox)[0]?.ownerEscalationDueAtMs);
    yield* sql`UPDATE factory_steering_holds SET state='released'`;
    assert.isNull((yield* inbox)[0]?.holdSinceMs);
    yield* sql`UPDATE factory_steering_commands SET blocked_reason='tool_wait_deadline'`;
    yield* sql`INSERT INTO factory_steering_blocked_escalations
      (command_id,blocked_reason,escalated_by,recipient,escalated_at)
      VALUES ('command','tool_wait_deadline','bob','former','2026-12-11T13:10:00.123Z')`;
    yield* sql`INSERT INTO factory_steering_stops(command_id,payload_json,request_id,attempt_id,state,received_at)
      VALUES ('stop','{}','root','attempt','delivered','2026-12-11T13:10:00Z')`;
    yield* sql`INSERT INTO factory_steering_stop_holds(command_id,request_id,step_id,stopped_at,cursor_attempt_id,
      cursor_epoch,state,escalated_by,escalation_recipient,escalated_at)
      VALUES ('stop','root','build','2026-12-11T13:10:00Z','attempt',1,'not_holding','bob','former','2026-12-11T13:10:01.123Z')`;
    const [urgent] = yield* inbox;
    assert.strictEqual(urgent?.blockedEscalationAtMs, since);
    assert.strictEqual(urgent?.stopEscalationAtMs, since + 1000);
    assert.isNull((yield* author)[0]?.blockedEscalationAtMs);
    assert.isNull((yield* author)[0]?.stopEscalationAtMs);
    yield* sql`UPDATE factory_steering_commands SET withdrawn_at='2026-12-11T13:11:00Z'`;
    assert.isNull((yield* inbox)[0]?.blockedEscalationAtMs);
    assert.strictEqual((yield* inbox)[0]?.stopEscalationAtMs, since + 1000);
    yield* sql`UPDATE factory_steering_stop_holds SET state='released'`;
    assert.isNull((yield* inbox)[0]?.stopEscalationAtMs);
    yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id='root'`;
    yield* sql`UPDATE factory_collab_shared SET assignee=NULL WHERE project='alpha'`;
    assert.isNull((yield* inbox)[0]?.assignee);
    yield* sql`UPDATE factory_collab_shared SET assignee='bob' WHERE project='alpha'`;
    assert.isNull(
      (yield* readBoardOperations(sql, projectId, [item], SteeringAuthorId.make("outsider")))[0]
        ?.assignee,
    );
    yield* sql`UPDATE factory_project_memberships SET expires_at_ms=1 WHERE project_id='alpha' AND actor_id='bob'`;
    assert.isNull((yield* inbox)[0]?.assignee);
    assert.strictEqual(current?.updatedAtMs, Date.parse("2026-12-11"));
    yield* sql`UPDATE factory_steering_decisions SET opened_at='2026-12-12T01:02:03.456Z'
      WHERE decision_id='gate:run:review:release'`;
    assert.strictEqual((yield* board)[0]?.updatedAtMs, Date.parse("2026-12-12T01:02:03.456Z"));
    yield* sql`UPDATE factory_work_items SET updated_at_ms=${Date.parse("2026-12-12T01:02:55Z")}`;
    for (const view of [board, inbox]) {
      const [waiting] = yield* view;
      assert.strictEqual(waiting?.updatedAtMs, Date.parse("2026-12-12T01:02:55Z"));
      assert.strictEqual(waiting?.approvalOpenedAtMs, Date.parse("2026-12-12T01:02:03.456Z"));
    }
    yield* sql`UPDATE factory_work_items SET updated_at_ms=10`;
    yield* sql`UPDATE factory_steering_decisions SET state='closed',action='approve',decided_at='2026-12-12T01:03:00Z'
      WHERE decision_id='gate:run:review:release'`;
    for (const view of [board, inbox]) {
      const [reviewed] = yield* view;
      assert.propertyVal(reviewed, "releaseAction", "approve");
      assert.strictEqual(reviewed?.pendingApprovals, 0);
      assert.isNull(reviewed?.approvalOpenedAtMs);
      assert.strictEqual(reviewed?.reviewedAtMs, Date.parse("2026-12-12T01:03:00Z"));
    }
    yield* sql`INSERT INTO factory_org_project_budgets(project_id,budget_id,scope_id,max_turns,max_cost_usd,exceeded,exceeded_reason,updated_at_ms)
      VALUES ('alpha','after-review','alpha',1,10,1,'max_turns',7)`;
    yield* sql`INSERT INTO factory_approval_wakeups(wakeup_id,decision_id,correlation_id,interpreted_run_id,gate_id,
      intent_revision,status,created_at_ms,last_error) VALUES ('wake','gate:run:review:release','corr','run','release',
      0,'pending',2,'Retry [budget_cap_reached].')`;
    const control = (mode: "freeze" | "drain" | "open") =>
      sql`INSERT INTO factory_steering_control_changes(mode,previous_mode,set_by,role,set_at,reason)
        VALUES (${mode},'open','alice','owner','2026-12-12','private reason')`;
    yield* control("freeze");
    assert.propertyVal((yield* board)[0], "controlHold", "freeze");
    yield* sql`UPDATE factory_candidate_jobs SET status='pending'`;
    assert.propertyVal((yield* board)[0], "buildNotice", "checks_frozen");
    for (const status of ["cancelled", "pr_opened"]) {
      yield* sql`UPDATE factory_execution_correlations SET status=${status}`;
      const [ended] = yield* board;
      assert.deepInclude(ended, { execution: status, verification: "pending" });
      assert.isUndefined(ended?.buildNotice, status);
    }
    yield* sql`UPDATE factory_execution_correlations SET status='running'`;
    yield* sql`UPDATE factory_candidate_jobs SET status='running',claimed_at_ms=1`;
    assert.propertyVal((yield* board)[0], "buildNotice", "checks_frozen");
    yield* sql`UPDATE factory_candidate_jobs SET claimed_at_ms=unixepoch('subsec')*1000`;
    assert.isUndefined((yield* board)[0]?.buildNotice);
    yield* control("open");
    yield* sql`UPDATE factory_candidate_jobs SET claimed_at_ms=1`;
    assert.propertyVal((yield* board)[0], "buildNotice", "checks_restarting");
    yield* sql`UPDATE factory_execution_correlations SET status='cancelled'`;
    assert.isUndefined((yield* board)[0]?.buildNotice, "cancelled before check recovery");
    yield* sql`UPDATE factory_execution_correlations SET status='running'`;
    yield* sql`UPDATE factory_candidate_jobs SET status='verified',claimed_at_ms=NULL`;
    yield* control("drain");
    assert.propertyVal((yield* board)[0], "controlHold", null);
    yield* control("open");
    yield* sql`UPDATE factory_approval_wakeups SET status='failed',attempt_count=3,completed_at_ms=123,
      last_error='private provider detail'`;
    for (const view of [board, inbox]) {
      const [stopped] = yield* view;
      assert.propertyVal(stopped, "approvalResumeFailedAtMs", 123);
      assert.strictEqual(stopped?.pendingApprovals, 0);
      assert.notInclude(JSON.stringify(stopped), "private provider detail");
    }
    yield* sql`UPDATE factory_requests SET intent_revision=1 WHERE request_id='root'`;
    assert.propertyVal((yield* board)[0], "approvalResumeFailedAtMs", null);
    yield* sql`UPDATE factory_requests SET intent_revision=0 WHERE request_id='root'`;
    yield* sql`UPDATE factory_interpreter_runs SET pending_decision_id='gate:run:next:other'`;
    assert.propertyVal((yield* board)[0], "approvalResumeFailedAtMs", null);
    yield* sql`UPDATE factory_interpreter_runs SET pending_decision_id='gate:run:review:release'`;
    yield* sql`UPDATE factory_approval_wakeups SET status='pending',attempt_count=0,completed_at_ms=NULL,
      last_error='Retry [budget_cap_reached].'`;
    assert.propertyVal((yield* board)[0], "approvalResumeFailedAtMs", null);
    yield* sql`UPDATE factory_interpreter_runs SET pending_decision_id='gate:run:next:other'`;
    assert.isNull(
      (yield* board)[0]?.budgetHold,
      "The previous approval cannot block a new decision",
    );
    yield* sql`UPDATE factory_interpreter_runs SET pending_decision_id='gate:run:review:release'`;
    for (const view of [board, inbox]) {
      assert.deepInclude((yield* view)[0], {
        intake: "dispatched",
        run: "waiting_approval",
        budgetHold: "max_turns",
        budgetHoldScope: "project",
        budgetHoldRunId: FactoryRunId.make("outer"),
      });
    }
    yield* sql`UPDATE factory_interpreter_runs SET status='running', current_node_id='build'`;
    yield* sql`UPDATE factory_org_request_budgets SET exceeded=1,exceeded_reason='max_cost_usd'`;
    assert.deepInclude((yield* board)[0], {
      budgetHold: "max_cost_usd",
      budgetHoldScope: "request",
    });
    yield* sql`UPDATE factory_dispatch_outbox SET turn_id='accepted' WHERE dispatch_id='charge'`;
    assert.isNull((yield* board)[0]?.budgetHold);
    for (const [message, hold] of [
      ["Check the second review in Project setup.", "second_review"],
      ["Factory could not read the builds switch for the second review.", "review_builds"],
      [
        "The second review may already have started. Check its status in Run detail before this build continues.",
        "review_started",
      ],
    ] as const) {
      yield* sql`UPDATE factory_approval_wakeups SET last_error=${message}`;
      for (const view of [board, inbox]) assert.propertyVal((yield* view)[0], "dispatchHold", hold);
    }
    const unconfirmed =
      'Provider step "build" failed (outcome_unknown): Outcome and cost for charge are unconfirmed. Reconcile this dispatch before starting another attempt.';
    yield* sql`UPDATE factory_dispatch_outbox SET status='dispatched',settled_at_ms=NULL WHERE dispatch_id='charge'`;
    yield* sql`UPDATE factory_approval_wakeups SET last_error=${unconfirmed}`;
    for (const view of [board, inbox]) {
      assert.propertyVal((yield* view)[0], "dispatchHold", "outcome_unknown");
      assert.propertyVal((yield* view)[0], "approvalResumeFailedAtMs", null);
    }
    yield* sql`UPDATE factory_approval_wakeups SET intent_revision=1`;
    assert.propertyVal((yield* board)[0], "dispatchHold", null);
    yield* sql`UPDATE factory_approval_wakeups SET intent_revision=0`;
    yield* sql`UPDATE factory_dispatch_outbox SET status='completed',settled_at_ms=1,debit_pending=1 WHERE dispatch_id='charge'`;
    assert.propertyVal((yield* board)[0], "dispatchHold", null);
    yield* sql`UPDATE factory_approval_wakeups SET last_error='Pending budget debit for charge: private detail'`;
    assert.propertyVal((yield* board)[0], "dispatchHold", "debit_pending");
    yield* sql`UPDATE factory_dispatch_outbox SET debit_pending=0 WHERE dispatch_id='charge'`;
    assert.propertyVal((yield* board)[0], "dispatchHold", null);
    yield* sql`UPDATE factory_approval_wakeups SET last_error='Retry [budget_cap_reached].'`;
    yield* sql`UPDATE factory_dispatch_outbox SET turn_id=NULL WHERE dispatch_id='charge'`;
    yield* sql`UPDATE factory_requests SET intent_revision=1 WHERE request_id='root'`;
    assert.isNull((yield* board)[0]?.budgetHold);
    yield* sql`UPDATE factory_requests SET intent_revision=0 WHERE request_id='root'`;
    yield* sql`UPDATE factory_approval_wakeups SET intent_revision=1`;
    assert.isNull((yield* board)[0]?.budgetHold);
    yield* sql`UPDATE factory_approval_wakeups SET intent_revision=0,status='completed'`;
    assert.isNull((yield* board)[0]?.budgetHold);
    yield* sql`INSERT INTO factory_workflow_starter_runs(run_id,workflow_name,version,idempotency_key,project_id,status,started_at_ms,error_message)
      VALUES ('outer','build',1,'key','alpha','pending',1,'Paused [budget_cap_reached].')`;
    yield* sql`UPDATE factory_workflow_starter_runs SET status='failed',
      error_message='Candidate finalization failed after step "build" (no_commit_advance): internal'`;
    yield* sql`UPDATE factory_dispatch_outbox SET structured_output_json=${JSON.stringify("Conflicting checks. " + "x".repeat(800))} WHERE dispatch_id='charge'`;
    yield* sql`UPDATE factory_dispatch_outbox SET status='interrupted',error_message='Factory restarted too often and stopped trying to continue' WHERE dispatch_id='charge'`;
    assert.propertyVal((yield* board)[0], "buildNotice", "restart_limit");
    assert.propertyVal((yield* inbox)[0], "buildNotice", "restart_limit");
    yield* sql`UPDATE factory_interpreter_runs SET status='cancelled'`;
    assert.isUndefined(
      (yield* board)[0]?.buildNotice,
      "cancelled after reaching the restart limit",
    );
    yield* sql`UPDATE factory_interpreter_runs SET status='running'`;
    yield* sql`UPDATE factory_dispatch_outbox SET status='completed',error_message=NULL WHERE dispatch_id='charge'`;
    assert.isUndefined((yield* board)[0]?.buildNotice);
    assert.propertyVal((yield* board)[0], "builderNote", "Conflicting checks. " + "x".repeat(380));
    assert.isNull((yield* readBoardOperations(sql, projectId, [item]))[0]?.builderNote);
    yield* sql`UPDATE factory_workflow_starter_runs SET status='pending',error_message='Paused [budget_cap_reached].'`;
    yield* sql`UPDATE factory_intake_outbox SET status='claimed',dispatched_run_id=NULL,attempts=1,
      claimed_at_ms=1,payload_json='{"intentRevision":0}'`;
    yield* sql`UPDATE factory_work_items SET workflow_run_id=NULL`;
    assert.strictEqual((yield* board)[0]?.budgetHoldScope, "request");
    yield* control("freeze");
    yield* sql`UPDATE factory_workflow_starter_runs SET error_message=NULL`;
    yield* sql`UPDATE factory_dispatch_outbox SET turn_id='accepted' WHERE dispatch_id='charge'`;
    yield* sql`UPDATE factory_candidate_jobs SET intent_revision=1`;
    assert.propertyVal((yield* board)[0], "buildNotice", "result_frozen");
    yield* sql`UPDATE factory_dispatch_outbox SET debit_pending=1 WHERE dispatch_id='charge'`;
    assert.isUndefined((yield* board)[0]?.buildNotice);
    yield* sql`UPDATE factory_dispatch_outbox SET debit_pending=0,turn_id=NULL WHERE dispatch_id='charge'`;
    yield* sql`UPDATE factory_candidate_jobs SET intent_revision=0`;
    yield* control("open");
    yield* sql`UPDATE factory_workflow_starter_runs SET error_message='Workflow changed'`;
    assert.isUndefined((yield* board)[0]?.stoppedStartAction, "a retry remains claimed");
    yield* sql`UPDATE factory_intake_outbox SET status='failed'`;
    yield* sql`UPDATE factory_workflow_starter_runs SET status='running'`;
    assert.isUndefined(
      (yield* board)[0]?.stoppedStartAction,
      "a live starter wins over an outbox error",
    );
    yield* sql`UPDATE factory_workflow_starter_runs SET status='pending'`;
    yield* runFactoryFeatureMigrations();
    const definitions = makeFakeWorkflowDefinitionStore();
    const saved = definitions.seedPublished(createIntakeWorkflow(projectId));
    const active = definitions.seedPublished({ ...saved.definition, version: 2 });
    yield* sql`UPDATE factory_execution_correlations SET workflow_digest=${saved.canonicalSha256},interpreted_run_id='future'`;
    yield* sql`INSERT INTO factory_feature_runs(feature_id,project_id,request_id,plan_json,active_run_id,base_sha,selected,progress_json)
      VALUES ('feature','alpha','root','[]','outer','base',1,'[{"id":"one","title":"One","state":"building"}]')`;
    const [parent] = yield* readBoardOperations(
      sql,
      projectId,
      [item],
      undefined,
      approvalRoles,
      () => Effect.succeedSome(active),
    );
    assert.isUndefined(parent?.stoppedStartAction);
    assert.strictEqual(parent?.execution, "running");
    assert.strictEqual(parent?.feature?.tickets[0]?.state, "building");
    assert.isNull(parent?.restartable);
    yield* sql`UPDATE factory_feature_runs SET progress_json='[{"id":"one","title":"One","state":"failed","revision":1}]'`;
    yield* sql`UPDATE factory_execution_correlations SET workflow_version=1`;
    yield* sql`INSERT INTO factory_feature_children(child_key,feature_id,project_id,ticket_id,revision,ordinal,
      request_id,workflow_name,ticket_digest,depends_on_json,content_json,status,created_at_ms,updated_at_ms)
      VALUES ('child','feature','alpha','one',1,0,'ticket-one','build',${"a".repeat(64)},'[]','{}','failed',1,1)`;
    yield* sql`INSERT INTO factory_workflow_starter_runs(run_id,workflow_name,version,idempotency_key,project_id,status,started_at_ms)
      VALUES ('child-run','build',1,'child','alpha','failed',1)`;
    const [noneFinished] = yield* readBoardOperations(
      sql,
      projectId,
      [item],
      undefined,
      approvalRoles,
      () => Effect.succeedSome(active),
      () => Effect.succeedSome(saved),
    );
    assert.strictEqual(noneFinished?.stoppedStartAction, "resubmit");
    assert.isUndefined(noneFinished?.restoreWorkflow);
    yield* sql`UPDATE factory_feature_runs SET progress_json=json_insert(progress_json,'$[#]',json_object('id','two','title','Two','state','verified'))`;
    const [missing] = yield* readBoardOperations(
      sql,
      projectId,
      [item],
      undefined,
      approvalRoles,
      () => Effect.succeedSome(active),
      () => Effect.succeedNone,
    );
    assert.strictEqual(missing?.stoppedStartAction, "resubmit");
    assert.isUndefined(missing?.restoreWorkflow);
    yield* runFactoryEvidenceMigrations();
    yield* runFactoryIdeationMigrations();
    const frozen = JSON.stringify([
      {
        criterionId: "checkout",
        expectedObservations: ["Checkout is visible"],
        platform: "web",
        setup: "Open the candidate",
        stepId: "build",
        steps: ["Open the cart"],
        title: "Checkout",
      },
    ]);
    const criteriaHash = sha256Hex(frozen);
    const result = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`UPDATE factory_dispatch_outbox SET debit_pending=0 WHERE dispatch_id='prior'`;
          yield* sql`INSERT INTO factory_ideation_sessions
      (session_id,project_id,request_id,owner_actor_id,stage,created_at_ms,updated_at_ms,frozen_criteria_json,frozen_criteria_sha256)
      VALUES ('session','alpha','root','alice','ready_for_build',1,1,${frozen},${criteriaHash})`;
          yield* sql`INSERT INTO factory_evidence_criteria
      (criterion_id,request_id,intent_revision,platform,title,expectation_text,text_sha256,scope_step_ids_json,created_at_ms)
      VALUES ('checkout','root',0,'web','Checkout','Checkout is visible',${sha256Hex("Checkout is visible")},'["build"]',1)`;
          yield* sql`UPDATE factory_execution_correlations SET workflow_id='build',pm_actor_id='alice',spec_id='session',criteria_hash=${criteriaHash}`;
          yield* sql`UPDATE factory_intake_outbox SET payload_json=${JSON.stringify({ projectId: "alpha", requestId: "root", pmThreadId: "root", pmActorId: "alice", specId: "session", criteriaHash, intentRevision: 0, defaultWorkflowSha: saved.canonicalSha256, defaultWorkflowVersion: 1 })}`;
          yield* sql`UPDATE factory_feature_runs SET plan_json='[{"id":"one"}]',progress_json='[{"id":"one","title":"One","state":"verified","revision":1}]'`;
          yield* sql`UPDATE factory_feature_children SET status='dispatched',run_id='child-run'`;
          yield* sql`UPDATE factory_workflow_starter_runs SET status='completed' WHERE run_id='child-run'`;
          const [operation] = yield* readBoardOperations(
            sql,
            projectId,
            [item],
            undefined,
            approvalRoles,
            () => Effect.succeedSome(active),
            () => Effect.succeedSome(saved),
          ).pipe(
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromUnknown({ T3CODE_FACTORY_EXECUTION_ENABLED: "1" }),
            ),
          );
          assert.deepInclude(operation, {
            stoppedStartAction: "resubmit",
            restoreWorkflow: "owner",
            restartable: null,
          });
          return yield* Effect.fail("rollback fixture" as const);
        }),
      )
      .pipe(Effect.flip);
    assert.strictEqual(result, "rollback fixture");
    yield* sql`DELETE FROM factory_workflow_starter_runs WHERE run_id='child-run'`;
    yield* sql`DELETE FROM factory_feature_runs`;
    yield* sql`UPDATE factory_execution_correlations SET workflow_digest=NULL,workflow_version=NULL,interpreted_run_id='run'`;
    yield* sql`UPDATE factory_workflow_starter_runs SET status='failed'`;
    assert.deepInclude((yield* board)[0], {
      run: "failed",
      execution: "failed",
      stoppedStartAction: "resubmit",
      restartable: null,
      spendUsd: 1.25,
    });
    yield* sql`UPDATE factory_interpreter_runs SET status='waiting_approval'`;
    assert.isNull((yield* board)[0]?.restartable);
    yield* sql`UPDATE factory_interpreter_runs SET status='running'`;
    yield* sql`UPDATE factory_candidate_jobs SET status='pending'`;
    assert.isNull((yield* board)[0]?.restartable);
    yield* sql`UPDATE factory_candidate_jobs SET status='verified'`;
    yield* sql`UPDATE factory_execution_correlations SET interpreted_run_id='not-yet-pinned'`;
    assert.deepInclude((yield* board)[0], {
      execution: "failed",
      run: "failed",
      restartable: "start",
      stoppedStartAction: "retry",
    });
    assert.deepInclude((yield* readBoardOperations(sql, projectId, [item]))[0], {
      stoppedStartAction: "retry",
      restartable: null,
      startError: null,
    });
    yield* sql`UPDATE factory_execution_correlations SET interpreted_run_id='run'`;
    yield* sql`UPDATE factory_workflow_starter_runs SET status='pending'`;
    assert.deepInclude((yield* board)[0], {
      execution: "failed",
      run: "failed",
      restartable: "start",
      stoppedStartAction: "retry",
    });
    yield* sql`UPDATE factory_intake_outbox SET status='claimed'`;
    yield* sql`UPDATE factory_dispatch_outbox SET status='reserved',settled_at_ms=NULL WHERE dispatch_id='charge'`;
    yield* sql`UPDATE factory_workflow_starter_runs SET error_message=${unconfirmed}`;
    const unknown = (yield* board)[0];
    assert.deepInclude(unknown, { dispatchHold: "outcome_unknown", restartable: null });
    assert.isUndefined(unknown?.stoppedStartAction);
    yield* sql`UPDATE factory_dispatch_outbox SET status='completed',turn_id='accepted',settled_at_ms=1 WHERE dispatch_id='charge'`;
    for (const view of [board, inbox]) {
      assert.deepInclude((yield* view)[0], { intake: "claimed", startError: null });
    }
    yield* sql`UPDATE factory_workflow_starter_runs SET error_message='Unrelated refusal'`;
    assert.strictEqual((yield* board)[0]?.intake, "retry_pending");
    yield* sql`UPDATE factory_dispatch_outbox SET turn_id=NULL WHERE dispatch_id='charge'`;
    yield* sql`UPDATE factory_workflow_starter_runs SET error_message='Paused [budget_cap_reached].'`;
    yield* sql`UPDATE factory_dispatch_outbox SET status='completed',settled_at_ms=1 WHERE dispatch_id='charge'`;
    yield* sql`UPDATE factory_requests SET intent_revision=1 WHERE request_id='root'`;
    for (const view of [board, inbox]) {
      assert.deepInclude((yield* view)[0], {
        intake: "brief_changed",
        budgetHold: null,
        budgetHoldScope: null,
        budgetHoldRunId: null,
      });
    }
    yield* sql`UPDATE factory_requests SET intent_revision=0 WHERE request_id='root'`;
    yield* sql`UPDATE factory_work_items SET workflow_run_id='outer'`;
    yield* sql`UPDATE factory_intake_outbox SET status='dispatched',dispatched_run_id='outer',attempts=0,
      claimed_at_ms=NULL,payload_json='{}'`;
    yield* sql`DELETE FROM factory_workflow_starter_runs WHERE run_id='outer'`;
    yield* sql`UPDATE factory_approval_wakeups SET status='pending',last_error='another error'`;
    assert.isNull((yield* board)[0]?.budgetHold);
    yield* sql`UPDATE factory_approval_wakeups SET last_error='Retry [budget_cap_reached].'`;
    yield* sql`UPDATE factory_org_request_budgets SET exceeded=0,exceeded_reason=NULL`;
    assert.strictEqual((yield* board)[0]?.budgetHoldScope, "project");
    yield* sql`UPDATE factory_org_project_budgets SET exceeded=0,exceeded_reason=NULL`;
    assert.deepInclude((yield* board)[0], {
      budgetHold: "reserved",
      budgetHoldScope: "project",
    });
    yield* sql`UPDATE factory_dispatch_outbox SET debit_pending=0 WHERE dispatch_id='prior'`;
    assert.isNull((yield* board)[0]?.budgetHold);
    yield* sql`INSERT INTO factory_member_settings(project_id,actor_id,max_cost_usd) VALUES ('alpha','alice',0)`;
    yield* sql`UPDATE factory_execution_correlations SET pm_actor_id='alice' WHERE correlation_id='corr'`;
    assert.deepInclude((yield* board)[0], {
      budgetHold: "max_cost_usd",
      budgetHoldScope: "member",
      budgetHoldRunId: FactoryRunId.make("outer"),
    });
    yield* sql`UPDATE factory_approval_wakeups SET intent_revision=1`;
    assert.isNull((yield* board)[0]?.budgetHold);
    yield* sql`UPDATE factory_approval_wakeups SET intent_revision=0`;
    yield* sql`UPDATE factory_member_settings SET max_cost_usd=NULL`;
    assert.isNull((yield* board)[0]?.budgetHold);
    yield* sql`UPDATE factory_interpreter_runs SET status='waiting_approval',current_node_id='review'`;
    for (const status of ["superseded", "failed", "cancelled", "timed_out", "budget_exceeded"]) {
      yield* sql`UPDATE factory_execution_correlations SET status=${status}`;
      for (const view of [board, inbox]) {
        assert.strictEqual((yield* view)[0]?.verification, "superseded", status);
      }
    }
    yield* sql`UPDATE factory_execution_correlations SET status='cancelled', pending_delivery='create'`;
    for (const view of [board, inbox]) {
      assert.strictEqual((yield* view)[0]?.execution, "remote_unknown_parked");
    }
    yield* sql`UPDATE factory_execution_correlations SET pending_delivery=NULL, pr_number=8`;
    assert.strictEqual((yield* board)[0]?.execution, "cancelled");
    yield* sql`UPDATE factory_execution_correlations SET pr_url='https://github.com/Org/App/pull/8'`;
    assert.strictEqual((yield* board)[0]?.prUrl, "https://github.com/Org/App/pull/8");
    yield* sql`UPDATE factory_execution_correlations SET pr_url=NULL`;
    for (const feedback of ["changes_requested", "ci_failed"]) {
      yield* sql`UPDATE factory_execution_correlations SET status='pr_opened',pr_number=8,
        pr_head_sha='head',repair_head_sha='original',repair_reason=${feedback}`;
      const [corrected] = yield* board;
      assert.strictEqual(corrected?.execution, "pr_" + feedback);
      assert.strictEqual(corrected?.prCorrections, 1);
      yield* sql`UPDATE factory_execution_correlations SET repair_head_sha=pr_head_sha`;
      assert.strictEqual((yield* board)[0]?.prCorrections, 0);
      yield* sql`UPDATE factory_execution_correlations SET pr_head_sha='previous'`;
      assert.strictEqual((yield* board)[0]?.execution, "pr_opened");
    }
    yield* sql`UPDATE factory_execution_correlations SET status='running', pr_number=NULL,
      pr_head_sha=NULL, repair_head_sha=NULL, repair_reason=NULL`;
    yield* sql`UPDATE factory_steering_decisions SET card_json=json_set(card_json,'$.binding.build','replacement')`;
    assert.isNull((yield* board)[0]?.reviewedAtMs);
    yield* sql`UPDATE factory_steering_decisions SET state='open',action=NULL,decided_at=NULL`;
    assert.isNull((yield* board)[0]?.approver);
    yield* sql`UPDATE factory_steering_decisions SET card_json=json_set(card_json,'$.binding.build','build','$.binding.headRevision','replacement')`;
    assert.strictEqual((yield* board)[0]?.pendingApprovals, 0);
    yield* sql`UPDATE factory_steering_decisions SET card_json=json_set(card_json,'$.binding.headRevision','head')`;
    yield* sql`UPDATE factory_requests SET intent_revision=1`;
    assert.strictEqual((yield* board)[0]?.verification, "superseded");
    assert.isNull((yield* board)[0]?.approvalOpenedAtMs);
    assert.strictEqual((yield* board)[0]?.pendingApprovals, 0);
    assert.isNull((yield* board)[0]?.approver);
    assert.strictEqual((yield* board)[0]?.updatedAtMs, 10);

    yield* sql`UPDATE factory_execution_correlations SET base_branch='main',repo='org/shop'`;
    assert.strictEqual((yield* board)[0]?.deliveryTarget, "github");
    yield* sql`UPDATE factory_execution_correlations SET repo=NULL`;
    assert.strictEqual((yield* board)[0]?.deliveryTarget, "local");
    yield* sql`UPDATE factory_execution_correlations SET status='merged',merge_commit_sha='new-merge'`;
    assert.strictEqual((yield* board)[0]?.execution, "remote_unknown_parked");
    yield* sql`UPDATE factory_execution_correlations SET local_delivery='{}'`;
    assert.strictEqual((yield* board)[0]?.execution, "merged");
    assert.strictEqual((yield* board)[0]?.deliveryKind, "local");
    yield* sql`UPDATE factory_execution_correlations SET local_delivery='{"undo":{"completed":true}}'`;
    const [undone] = yield* board;
    assert.strictEqual(undone?.deliveryKind, "local");
    assert.isTrue(undone?.deliveryUndone);
    yield* sql`UPDATE factory_execution_correlations SET local_delivery=NULL`;
    yield* sql`UPDATE factory_execution_correlations SET merge_method='merge',merge_commit_sha=NULL`;
    assert.strictEqual((yield* board)[0]?.execution, "remote_unknown_parked");
    yield* sql`UPDATE factory_execution_correlations SET merge_commit_sha='new-merge'`;
    assert.strictEqual((yield* board)[0]?.execution, "merged");
    yield* sql`INSERT INTO factory_revert_operations(revert_id, source_correlation_id,source_merge_sha,source_merge_method,
      revert_branch,status,actor_id,reason,created_at_ms,completed_at_ms)
      VALUES ('stale','corr','old-merge','merge','old','failed','op','test',120,150),
        ('previous','corr','new-merge','merge','failed','failed','op','test',100,100),
        ('current','corr','new-merge','merge','new','verified_restored','op','test',100,110)`;
    for (const view of [board, inbox]) {
      assert.strictEqual((yield* view)[0]?.rollback, "remote_unknown_parked");
    }
    yield* sql`UPDATE factory_execution_correlations SET pre_run_tree_sha='original',
      pr_number=8, pr_url='https://github.com/Org/App/pull/8'`;
    yield* sql`UPDATE factory_revert_operations SET pre_run_tree_sha='original', source_pr_number=8`;
    const receipt = {
      revert_pr_number: 101,
      revert_pr_url: "https://github.com/org/app/pull/101",
      post_revert_tree_sha: "preserved-later-edit",
      exact_tree_match: 0,
    };
    for (const patch of [
      { revert_pr_number: null },
      { revert_pr_url: null },
      { revert_pr_url: "https://github.com/other/app/pull/101" },
      { revert_pr_url: "https://github.com/org/app/pull/102" },
      { revert_pr_number: 8, revert_pr_url: "https://github.com/org/app/pull/8" },
      { post_revert_tree_sha: null },
      { exact_tree_match: null },
      { exact_tree_match: 1 },
    ]) {
      yield* sql`UPDATE factory_revert_operations SET ${sql.update({ ...receipt, ...patch })} WHERE revert_id='current'`;
      for (const view of [board, inbox]) {
        assert.strictEqual(
          (yield* view)[0]?.rollback,
          "remote_unknown_parked",
          JSON.stringify(patch),
        );
      }
    }
    yield* sql`UPDATE factory_revert_operations SET ${sql.update(receipt)} WHERE revert_id='current'`;
    const restored = (yield* board)[0];
    assert.strictEqual(restored?.rollback, "verified_restored");
    assert.strictEqual(restored?.updatedAtMs, 110);
    assert.isNull(restored?.rollbackCheck ?? null);
    assert.isNull(restored?.checkSkippedBy ?? null);
    yield* sql`UPDATE factory_revert_operations SET check_skipped_by='owner-1', check_skipped_at_ms=1,
      check_skipped_reason='No preset.' WHERE revert_id='current'`;
    for (const view of [board, inbox]) {
      const skipped = (yield* view)[0];
      assert.strictEqual(skipped?.rollback, "verified_restored");
      assert.strictEqual(skipped?.rollbackCheck, "skipped");
      assert.strictEqual(skipped?.checkSkippedBy, "owner-1");
    }
    for (const change of [
      { merge_method: "squash" },
      { pr_number: 9 },
      { pre_run_tree_sha: "other" },
      { status: "remote_unknown_parked" },
      { pending_delivery: "merge" },
    ]) {
      yield* sql`UPDATE factory_execution_correlations SET ${sql.update(change)}`;
      for (const view of [board, inbox]) {
        assert.isNull((yield* view)[0]?.rollback, JSON.stringify(change));
      }
      yield* sql`UPDATE factory_execution_correlations SET merge_method='merge', pr_number=8,
        pre_run_tree_sha='original', status='merged', pending_delivery=NULL`;
    }

    // A prior unsuccessful attempt can sort after the active retry on a skewed clock.
    yield* sql`UPDATE factory_revert_operations SET created_at_ms=101, completed_at_ms=101
      WHERE revert_id='previous'`;
    for (const status of ["checking", "pr_opened"]) {
      const revertPrNumber = status === "pr_opened" ? 101 : null;
      yield* sql`UPDATE factory_revert_operations SET revert_pr_number=${revertPrNumber},
        status=${status}, error_message=NULL WHERE revert_id='current'`;
      assert.strictEqual((yield* board)[0]?.rollback, status);
      yield* sql`UPDATE factory_revert_operations SET error_message='Remote result unconfirmed' WHERE revert_id='current'`;
      for (const view of [board, inbox]) {
        const [hold] = yield* view;
        assert.strictEqual(hold?.rollback, "remote_unknown_parked");
        assert.strictEqual(hold?.prNumber, 8);
        assert.strictEqual(hold?.revertPrNumber, revertPrNumber);
      }
    }
    yield* sql`UPDATE factory_revert_operations SET revert_pr_url='https://github.com/Org/App/pull/101'
      WHERE revert_id='current'`;
    assert.strictEqual((yield* board)[0]?.revertPrUrl, "https://github.com/Org/App/pull/101");
    yield* sql`UPDATE factory_revert_operations SET revert_pr_url=NULL WHERE revert_id='current'`;

    // A broken chat projection should only remove that link from the ticket.
    yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('root','alpha','{',NULL)`;
    const degraded = (yield* board)[0];
    assert.isNull(degraded?.chatId);
    assert.strictEqual(degraded?.runId, "run");

    yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES
      ('queued','alpha','{"lineage":{"rootThreadId":"queued"}}',NULL)`;
    yield* sql`INSERT INTO factory_request_project_map VALUES ('queued','alpha',1)`;
    yield* sql`INSERT INTO factory_work_items(work_item_id,project_id,source,incident_key,occurrence_key,trigger_kind,
      idempotency_key,redacted_summary,payload_digest_sha256,redacted_field_count,severity,first_seen_at_ms,
      last_seen_at_ms,occurrence_count,request_id,created_at_ms,updated_at_ms)
      VALUES ('draft','alpha','manual','draft','first','manual','draft','summary',${"a".repeat(64)},0,'high',1,1,1,'queued',1,1)`;
    yield* sql`INSERT INTO factory_intake_outbox(outbox_id,work_item_id,project_id,idempotency_key,
      workflow_name,workflow_version,payload_json,status,created_at_ms,updated_at_ms)
      VALUES ('out','draft','alpha','draft','build',1,'{}','pending',1,1)`;
    const draft = { ...item, workItemId: WorkItemId.make("draft") };
    const owner = readBoardOperations(sql, projectId, [draft], SteeringAuthorId.make("alice"));
    const member = readBoardOperations(sql, undefined, [draft], SteeringAuthorId.make("bob"));
    assert.strictEqual((yield* owner)[0]?.settlementRevision, 0);
    const store = yield* IntakeStorePort.pipe(Effect.provide(IntakeStore.layer));
    for (const mode of ["drain", "freeze"] as const) {
      yield* control(mode);
      assert.isEmpty(yield* store.claimPendingOutbox());
      assert.strictEqual((yield* owner)[0]?.settlementRevision, mode === "freeze" ? null : 0, mode);
      for (const view of [owner, member]) {
        const [held] = yield* view;
        assert.propertyVal(held, "controlHold", mode);
        assert.notInclude(JSON.stringify(held), "private reason");
      }
      yield* sql`UPDATE factory_intake_outbox SET status='claimed',claimed_at_ms=1,attempts=1 WHERE outbox_id='out'`;
      assert.isEmpty(yield* store.claimPendingOutbox({ nowMs: 100_000 }));
      assert.propertyVal((yield* owner)[0], "controlHold", mode);
      yield* sql`UPDATE factory_intake_outbox SET status='pending',claimed_at_ms=NULL,attempts=0 WHERE outbox_id='out'`;
    }
    yield* control("open");
    assert.propertyVal((yield* member)[0], "controlHold", null);
    yield* sql`INSERT INTO factory_intake_settlements(outbox_id,revision,action,actor_id,at_ms)
      VALUES ('out',1,'settle','alice',200)`;
    assert.strictEqual((yield* owner)[0]?.settlementRevision, 1);
    for (const mode of ["drain", "freeze"] as const) {
      yield* control(mode);
      const [settled] = yield* owner;
      assert.strictEqual(settled?.intake, "settled");
      assert.isNull(settled?.settlementRevision, mode);
    }
    yield* control("open");
    yield* runComplianceMigrations();
    yield* sql`INSERT INTO factory_restore_recovery_state(singleton_id,mode,updated_at_ms)
      VALUES(1,'read_only_recovery',1)`;
    assert.isNull((yield* owner)[0]?.settlementRevision, "read-only recovery");
    yield* sql`UPDATE factory_restore_recovery_state SET mode='normal'`;
    assert.strictEqual((yield* owner)[0]?.settlementRevision, 1);
    const [paused] = yield* member;
    assert.strictEqual(paused?.intake, "settled");
    assert.strictEqual(paused?.updatedAtMs, 200);
    assert.isNull(paused?.settlementRevision);
    yield* sql`UPDATE factory_intake_outbox SET payload_json='{"intentRevision":0}' WHERE outbox_id='out'`;
    yield* sql`INSERT INTO factory_requests(request_id,intent_revision,created_at) VALUES ('queued',1,10)`;
    assert.strictEqual((yield* owner)[0]?.intake, "brief_changed");
    assert.isNull((yield* owner)[0]?.settlementRevision);
    assert.strictEqual((yield* member)[0]?.intake, "brief_changed");
    yield* sql`UPDATE factory_requests SET intent_revision=0 WHERE request_id='queued'`;
    assert.strictEqual((yield* owner)[0]?.settlementRevision, 1);
    yield* sql`INSERT INTO factory_intake_settlements(outbox_id,revision,action,actor_id,at_ms)
      VALUES ('out',2,'reopen','alice',300)`;
    assert.strictEqual((yield* member)[0]?.intake, "pending");
    assert.strictEqual((yield* owner)[0]?.settlementRevision, 2);
    yield* sql`UPDATE factory_requests SET intent_revision=1 WHERE request_id='queued'`;
    const previous = (yield* owner)[0];
    assert.deepStrictEqual(
      {
        intake: previous?.intake,
        settlement: previous?.settlementRevision,
        claims: (yield* store.claimPendingOutbox()).map((row) => row.workItemId),
      },
      { intake: "brief_changed", settlement: null, claims: [] },
      "A revision after reopening must retire the old brief before its first claim",
    );
    yield* sql`INSERT INTO factory_workflow_starter_runs(run_id,workflow_name,version,idempotency_key,project_id,status,started_at_ms)
      VALUES ('received','build',1,'draft','alpha','running',1)`;
    yield* control("freeze");
    assert.propertyVal((yield* member)[0], "controlHold", null);
    assert.strictEqual((yield* member)[0]?.intake, "pending");
    assert.deepStrictEqual(
      (yield* store.claimPendingOutbox()).map((row) => row.workItemId),
      [draft.workItemId],
      "A durable starter still needs its receipt acknowledged",
    );
    yield* control("open");
    yield* sql`DELETE FROM factory_workflow_starter_runs WHERE run_id='received'`;
    yield* sql`UPDATE factory_intake_outbox SET status='pending',attempts=0,claimed_at_ms=NULL WHERE outbox_id='out'`;
    yield* sql`UPDATE factory_requests SET intent_revision=0 WHERE request_id='queued'`;
    yield* sql`INSERT INTO factory_ingest_quarantine(failed_sequence,project_id,request_id,since_ms)
      VALUES(5,'alpha','queued',450)`;
    for (const view of [owner, member]) {
      const [held] = yield* view;
      assert.strictEqual(held?.intake, "quarantined");
      assert.strictEqual(held?.updatedAtMs, 450);
    }
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json='{' WHERE thread_id='queued'`;
    const [withoutChat] = yield* owner;
    assert.strictEqual(withoutChat?.requestId, "queued");
    assert.isNull(withoutChat?.chatId);
    assert.isNull(withoutChat?.settlementRevision);
    yield* sql`UPDATE factory_request_project_map SET project_id='beta' WHERE request_id='queued'`;
    assert.isNull((yield* owner)[0]?.requestId);
    yield* sql`UPDATE factory_request_project_map SET project_id='alpha' WHERE request_id='queued'`;
    yield* sql`UPDATE factory_ingest_quarantine SET released_at_ms=500, released_by='alice'`;
    assert.isNull((yield* owner)[0]?.requestId);
    assert.strictEqual((yield* member)[0]?.intake, "pending");
    assert.strictEqual((yield* owner)[0]?.intake, "pending");
    // A deferred request's queued build reads as deferred, with when it starts by itself, not
    // as queued and stuck. Its time arriving ends that, with nobody resuming it.
    assert.notProperty((yield* owner)[0], "deferral");
    yield* sql`INSERT INTO factory_collab_shared(project,request,deferred_reason,deferred_until_ms,
        deferred_by,deferred_at_ms) VALUES ('alpha','queued','Waiting on legal',5000,'alice',1)
      ON CONFLICT(project,request) DO UPDATE SET deferred_reason=excluded.deferred_reason,
        deferred_until_ms=excluded.deferred_until_ms, deferred_by=excluded.deferred_by,
        deferred_at_ms=excluded.deferred_at_ms`;
    for (const view of [owner, member]) {
      assert.deepStrictEqual((yield* view)[0]?.deferral, { untilMs: 5000 });
    }
    yield* sql`UPDATE factory_collab_shared SET deferred_until_ms=NULL WHERE request='queued'`;
    assert.deepStrictEqual((yield* owner)[0]?.deferral, { untilMs: null }, "until resumed");
    yield* sql`UPDATE factory_collab_shared SET deferred_until_ms=0 WHERE request='queued'`;
    assert.notProperty((yield* owner)[0], "deferral", "its time has come");
    yield* sql`UPDATE factory_collab_shared SET deferred_reason=NULL, deferred_until_ms=NULL,
      deferred_by=NULL, deferred_at_ms=NULL WHERE request='queued'`;
    yield* sql`UPDATE orchestration_v2_projection_threads
      SET payload_json='{"lineage":{"rootThreadId":"queued"}}' WHERE thread_id='queued'`;
    assert.strictEqual((yield* owner)[0]?.settlementRevision, 2);
    yield* sql`UPDATE factory_intake_outbox SET status='claimed',attempts=1 WHERE outbox_id='out'`;
    assert.isNull((yield* owner)[0]?.settlementRevision);
    yield* sql`INSERT INTO factory_ingest_quarantine(failed_sequence,project_id,request_id,since_ms)
      VALUES(6,'alpha','queued',501)`;
    assert.strictEqual((yield* owner)[0]?.intake, "quarantined");

    // A started build: an owner can settle it, and reopen it only once its run has ended.
    yield* sql`UPDATE factory_ingest_quarantine SET released_at_ms=600, released_by='alice'
      WHERE failed_sequence=6`;
    yield* sql`INSERT INTO factory_workflow_starter_runs(run_id,workflow_name,version,idempotency_key,project_id,status,started_at_ms)
      VALUES ('started','build',1,'draft','alpha','running',1)`;
    yield* sql`UPDATE factory_intake_outbox SET status='dispatched',dispatched_run_id='started'
      WHERE outbox_id='out'`;
    const started = Effect.map(owner, ([op]) => [op?.intake, op?.settlementRevision]);
    assert.deepStrictEqual(yield* started, ["dispatched", 2]);
    assert.isTrue((yield* owner)[0]?.settlementMayStop);
    yield* sql`UPDATE factory_workflow_starter_runs SET status='failed' WHERE run_id='started'`;
    assert.isFalse((yield* owner)[0]?.settlementMayStop);
    yield* sql`UPDATE factory_workflow_starter_runs SET status='running' WHERE run_id='started'`;
    yield* sql`INSERT INTO factory_intake_settlements(outbox_id,revision,action,actor_id,at_ms)
      VALUES ('out',3,'settle','alice',700)`;
    assert.deepStrictEqual(yield* started, ["settled", null], "No reopen while the run is live");
    assert.strictEqual((yield* member)[0]?.intake, "settled");
    yield* sql`UPDATE factory_workflow_starter_runs SET status='cancelled' WHERE run_id='started'`;
    assert.deepStrictEqual(yield* started, ["settled", 3]);
    yield* sql`UPDATE factory_requests SET intent_revision=1 WHERE request_id='queued'`;
    assert.deepStrictEqual(
      yield* started,
      ["settled", null],
      "No PR to return to after a new brief",
    );
    yield* sql`UPDATE factory_requests SET intent_revision=0 WHERE request_id='queued'`;
    assert.deepStrictEqual(yield* started, ["settled", 3]);

    assert.isTrue((yield* owner)[0]?.reopenQueuesBuild);
    // Settled after its PR opened, its workflow unfinished: reopen will not run the rest.
    assert.notProperty((yield* owner)[0], "stepsLeftAfterPr");
    yield* sql`INSERT INTO factory_interpreter_runs
      (run_id,project_id,workflow_id,version,canonical_sha256,template_pins_json,node_ids_json,
       definition_snapshot_json,input_json,idempotency_key,status,completed_node_ids_json,
       execution_context_json,pinned_at_ms,started_at_ms,updated_at_ms)
      VALUES ('interp-past-pr','alpha','build',1,${"c".repeat(64)},'{}','["open-pr","notify"]','{}',
        '{}','past-pr','cancelled','["open-pr"]','{}',1,1,1)`;
    yield* sql`INSERT INTO factory_execution_correlations
      (correlation_id,project_id,request_id,outer_run_id,interpreted_run_id,status,pr_number,
       created_at_ms,updated_at_ms)
      VALUES ('corr-past-pr','alpha','queued','started','interp-past-pr','pr_opened',7,1,1)`;
    for (const view of [owner, member]) {
      assert.isFalse((yield* view)[0]?.reopenQueuesBuild);
      assert.propertyVal((yield* view)[0], "stepsLeftAfterPr", "review");
    }
    yield* sql`UPDATE factory_execution_correlations SET status='merged'
      WHERE correlation_id='corr-past-pr'`;
    assert.propertyVal(
      (yield* owner)[0],
      "stepsLeftAfterPr",
      "merged",
      "A merged PR has no review",
    );
    yield* sql`UPDATE factory_interpreter_runs SET status='completed' WHERE run_id='interp-past-pr'`;
    assert.notProperty((yield* owner)[0], "stepsLeftAfterPr");
    yield* sql`UPDATE factory_execution_correlations SET pr_number=NULL, local_delivery='{}' WHERE correlation_id='corr-past-pr'`;
    assert.isFalse((yield* owner)[0]?.reopenQueuesBuild);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("shows a build held by a paused server to every viewer, without a start error", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runFactoryMigrations();
    yield* runIntakeMigrations();
    yield* runWorkflowCompositionMigrations();
    yield* runInterpreterMigrations();
    yield* runFactoryExecutionMigrations();
    yield* runFactorySteeringMigrations();
    yield* runOrgPolicyMigrations();
    yield* sql`CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT, project_id TEXT, payload_json TEXT, deleted_at TEXT)`;
    yield* sql`INSERT INTO factory_work_items(work_item_id,project_id,source,incident_key,occurrence_key,trigger_kind,
      idempotency_key,redacted_summary,payload_digest_sha256,redacted_field_count,severity,first_seen_at_ms,
      last_seen_at_ms,occurrence_count,request_id,created_at_ms,updated_at_ms)
      VALUES ('ticket','alpha','manual','incident','first','manual','key','summary',${"a".repeat(64)},0,'high',1,1,1,'root',1,1)`;
    yield* sql`INSERT INTO factory_intake_outbox(outbox_id,work_item_id,project_id,idempotency_key,
      workflow_name,workflow_version,payload_json,status,attempts,claimed_at_ms,last_error,created_at_ms,updated_at_ms)
      VALUES ('out','ticket','alpha','key','build',1,'{}','claimed',0,1,${LOCAL_COORDINATOR_PAUSED},1,1)`;
    yield* sql`INSERT INTO factory_workflow_starter_runs(run_id,workflow_name,version,idempotency_key,project_id,status,started_at_ms,error_message)
      VALUES ('outer','build',1,'key','alpha','pending',1,${LOCAL_COORDINATOR_PAUSED})`;
    const item = { projectId: ProjectId.make("alpha"), workItemId: WorkItemId.make("ticket") };
    const owner = readBoardOperations(sql, item.projectId, [item], SteeringAuthorId.make("alice"), [
      [item.projectId, "owner"],
    ]);
    const member = readBoardOperations(sql, item.projectId, [item], SteeringAuthorId.make("bob"));
    for (const view of [owner, member]) {
      assert.deepInclude((yield* view)[0], { workerPaused: true, startError: null });
    }
    yield* sql`UPDATE factory_workflow_starter_runs SET error_message='Setup required.'`;
    yield* sql`UPDATE factory_intake_outbox SET last_error='Setup required.'`;
    const [refused] = yield* owner;
    assert.notProperty(refused, "workerPaused");
    assert.strictEqual(refused?.startError, "Setup required.");
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("tells a check that never ran apart from one that ran again and failed", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runFactoryMigrations();
    yield* runIntakeMigrations();
    yield* runWorkflowCompositionMigrations();
    yield* runInterpreterMigrations();
    yield* runFactoryExecutionMigrations();
    yield* runFactorySteeringMigrations();
    yield* runOrgPolicyMigrations();
    yield* runFleetMigrations();
    yield* sql`INSERT INTO factory_fleet_workers(worker_id,host_name,os,labels_json,allowed_project_ids_json,capabilities_json,interactive_slots_total,headless_slots_total,status,isolation_mode,enrolled_at_ms)
      VALUES ('worker:1','Studio','macos','{}','["alpha"]','[]',0,1,'active','os_user_and_exclusive_slot',1)`;
    yield* sql`CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT, project_id TEXT, payload_json TEXT, deleted_at TEXT)`;
    yield* sql`INSERT INTO factory_work_items(work_item_id,project_id,source,incident_key,occurrence_key,trigger_kind,
      idempotency_key,redacted_summary,payload_digest_sha256,redacted_field_count,severity,first_seen_at_ms,
      last_seen_at_ms,occurrence_count,workflow_run_id,request_id,created_at_ms,updated_at_ms)
      VALUES ('ticket','alpha','manual','incident','first','manual','key','summary',${"a".repeat(64)},0,'high',1,1,1,'outer','root',1,1)`;
    yield* sql`INSERT INTO factory_execution_correlations(correlation_id,project_id,request_id,pm_thread_id,outer_run_id,
      interpreted_run_id,status,created_at_ms,updated_at_ms) VALUES ('corr','alpha','root','root','outer','run','failed',1,1)`;
    yield* sql`INSERT INTO factory_interpreter_runs(run_id,project_id,workflow_id,version,canonical_sha256,
      template_pins_json,node_ids_json,definition_snapshot_json,input_json,idempotency_key,status,
      current_node_id,completed_node_ids_json,execution_context_json,pinned_at_ms,started_at_ms,updated_at_ms)
      VALUES ('run','alpha','build',1,${"a".repeat(64)},'[]','["check","review"]','{}','{}','key',
        'failed','check','[]','{}',1,1,1)`;
    yield* sql`INSERT INTO factory_paused_checks(run_id,node_id,project_id,request_id,action_id,revision,
      attempt,presses,reason,program,message,paused_at_ms,ends_at_ms)
      VALUES ('run','check','alpha','root','lint','rev',2,1,'check_tool_missing','pnpm','did not run',1,99)`;
    yield* sql`INSERT INTO factory_distributed_jobs(job_id,project_id,request_id,run_id,step_id,action_id,content_sha256,
      revision,capability,version,timeout_ms,state,worker_id,deadline_ms,check_not_run_reason,created_at_ms,updated_at_ms)
      VALUES ('1','alpha','root','run','check','lint','hash','rev','node',1,30000,'indeterminate','worker:1',30000,'check_tool_missing',1,1),
        ('2','alpha','root','run','check#2','lint','hash','rev','node',1,30000,'indeterminate','worker:1',30000,'check_tool_missing',2,2)`;
    yield* sql`INSERT INTO factory_candidate_manifests(candidate_id,correlation_id,project_id,request_id,run_id,step_id,
      attempt_id,worker_id,lease_id,lease_fence,base_sha,head_sha,branch_name,workspace_path,build_id,build_digest,
      changed_paths_json,status,created_at_ms) VALUES ('id','corr','alpha','root','run','step','run:build','worker','lease',
      1,'base','head','branch','path','build','digest','[]','committed',10)`;
    yield* sql`UPDATE factory_candidate_jobs SET status='verified'`;
    yield* runRolesMigrations();
    yield* sql`INSERT INTO factory_request_project_map VALUES ('root','alpha',1)`;
    const item = { projectId: ProjectId.make("alpha"), workItemId: WorkItemId.make("ticket") };
    const board = readBoardOperations(sql, item.projectId, [item], SteeringAuthorId.make("alice"), [
      [item.projectId, "owner"],
    ]).pipe(Effect.map(([operation]) => operation));

    // Its time or its tries ran out while it waited.
    assert.isTrue((yield* board)?.checkNotRun);

    // Builds went off while it waited, which clears the mark.
    yield* sql`UPDATE factory_paused_checks SET paused_at_ms=NULL`;
    assert.isUndefined((yield* board)?.checkNotRun);

    yield* sql`UPDATE factory_distributed_jobs SET state='failed',check_not_run_reason=NULL,ok=0,
      output_sha256='hash' WHERE job_id='2'`;
    assert.isUndefined(
      (yield* board)?.checkNotRun,
      "A real failure reads as a check that never ran",
    );

    // The second try passed, and a later step failed.
    yield* sql`UPDATE factory_distributed_jobs SET state='passed',ok=1 WHERE job_id='2'`;
    yield* sql`UPDATE factory_interpreter_runs SET current_node_id='review',completed_node_ids_json='["check"]'`;
    assert.isUndefined((yield* board)?.checkNotRun);

    // While the check waits or runs again, an approval opened beside it can't be answered.
    yield* sql`UPDATE factory_interpreter_runs SET status='running',current_node_id='check',
      completed_node_ids_json='[]',pending_decision_id='gate:run:review:release'`;
    yield* sql`UPDATE factory_execution_correlations SET status='running'`;
    yield* sql`INSERT INTO factory_steering_decisions(decision_id,request_id,card_json,state,opened_at)
      VALUES ('gate:run:review:release','root',${JSON.stringify({
        decisionId: "gate:run:review:release",
        projectId: "alpha",
        requestId: "root",
        sourceThreadId: "root",
        stepId: "step:review",
        owner: "role:owner",
        permittedActions: ["approve", "reject"],
        binding: { intentRevision: 0, headRevision: "head", build: "build" },
      })},'open','2026-12-11')`;
    for (const pausedAt of [1, null]) {
      yield* sql`UPDATE factory_paused_checks SET paused_at_ms=${pausedAt}`;
      const shown = yield* board;
      assert.strictEqual(shown?.pendingApprovals, 0);
      assert.isUndefined(shown?.checkNotRun);
      assert.deepInclude(shown?.checkPause, { waiting: pausedAt !== null, approvalWaiting: true });
    }
    yield* sql`UPDATE factory_interpreter_runs SET status='waiting_approval',current_node_id='review',
      completed_node_ids_json='["check"]'`;
    const review = yield* board;
    assert.strictEqual(review?.pendingApprovals, 1);
    assert.isUndefined(review?.checkPause);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("counts feature usage once across rebuilds and delivery in one batch for the board", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runFactoryMigrations();
    yield* runIntakeMigrations();
    yield* runWorkflowCompositionMigrations();
    yield* runInterpreterMigrations();
    yield* runFactoryExecutionMigrations();
    yield* runFactorySteeringMigrations();
    yield* runOrgPolicyMigrations();
    yield* sql`CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT, project_id TEXT, payload_json TEXT, deleted_at TEXT)`;
    yield* sql`INSERT INTO factory_requests(request_id,created_at) VALUES ('root',1)`;
    yield* sql`INSERT INTO factory_work_items(work_item_id,project_id,source,incident_key,occurrence_key,trigger_kind,
      idempotency_key,redacted_summary,payload_digest_sha256,redacted_field_count,severity,first_seen_at_ms,
      last_seen_at_ms,occurrence_count,workflow_run_id,request_id,created_at_ms,updated_at_ms)
      VALUES ('ticket','alpha','manual','incident','first','manual','key','summary',${"a".repeat(64)},0,'high',1,1,1,'outer','root',1,1)`;
    yield* sql`INSERT INTO factory_execution_correlations(correlation_id,project_id,request_id,pm_thread_id,outer_run_id,
      interpreted_run_id,status,created_at_ms,updated_at_ms) VALUES ('corr','alpha','root','root','outer','run','running',1,1)`;

    yield* runFactoryFeatureMigrations();
    yield* sql`INSERT INTO factory_feature_children(child_key,feature_id,project_id,ticket_id,revision,ordinal,
      request_id,parent_request_id,workflow_name,ticket_digest,depends_on_json,content_json,status,run_id,created_at_ms,updated_at_ms)
      SELECT value->>0,'feature',value->>1,value->>2,value->>3,0,value->>4,'root','build',${"a".repeat(64)},'[]','{}',
        CASE WHEN value->>3=1 THEN 'superseded' ELSE 'dispatched' END,value->>0,1,1
      FROM json_each('[["a","alpha","one",1,"old"],["b","alpha","one",2,"new"],["c","alpha","two",2,"second"],
        ["d","alpha","two",1,"second"],["e","beta","foreign",1,"new-other"]]')`;
    yield* sql`INSERT INTO factory_org_budget_events(budget_id,scope_kind,project_id,request_id,event_kind,cost_usd_delta,recorded_at_ms)
      VALUES ('a','request','alpha','old','usage_recorded',0.1,1),
        ('b','request','alpha','new','usage_recorded',0.2,1),
        ('c','request','alpha','new','usage_recorded',0.2,2),
        ('p','project','alpha','new','usage_recorded',0.2,2),
        ('x','request','beta','new','usage_recorded',10,1),
        ('y','request','beta','new-other','usage_recorded',20,1)`;
    yield* sql`INSERT INTO factory_dispatch_outbox(dispatch_id,correlation_id,node_id,step_id,attempt_id,
      provider_family,model,status,project_id,request_id,input_digest,pricing_source,cost_usd,settled_at_ms,created_at_ms,updated_at_ms)
      VALUES('estimate','corr','build','step','old:build','codex','m','completed','alpha','old','input','tariff_estimate',0.1,1,1,1)`;
    const projectId = ProjectId.make("alpha");
    const item = { projectId, workItemId: WorkItemId.make("ticket") };
    let queries = 0;
    const read = (items: (typeof item)[]) =>
      readBoardOperations(sql, projectId, items).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          queries++;
          return Effect.succeed(statement);
        }),
      );
    assert.deepInclude((yield* read([item]))[0], {
      spendUsd: null,
      spendAtLeastUsd: 0.5,
      estimatedCharges: 1,
    });
    const single = queries;
    yield* sql`UPDATE factory_feature_children SET run_id=NULL,status='planned' WHERE request_id='second'`;
    assert.strictEqual((yield* read([item]))[0]?.spendUsd, 0.5);
    yield* sql`UPDATE factory_feature_children SET start_attempted=1 WHERE child_key='d'`;
    assert.strictEqual((yield* read([item]))[0]?.spendAtLeastUsd, 0.5);
    assert.isAbove(single, 0);
    yield* sql`UPDATE factory_execution_correlations SET status='merged',merge_commit_sha='head',local_delivery='{}'`;
    yield* sql`INSERT INTO factory_org_budget_events(budget_id,scope_kind,project_id,request_id,event_kind,cost_usd_delta,recorded_at_ms)
      VALUES ('d','request','alpha','second','usage_recorded',0.3,3)`;
    yield* sql`INSERT INTO factory_work_items(work_item_id,project_id,source,incident_key,occurrence_key,trigger_kind,
      idempotency_key,redacted_summary,payload_digest_sha256,redacted_field_count,severity,first_seen_at_ms,
      last_seen_at_ms,occurrence_count,workflow_run_id,request_id,created_at_ms,updated_at_ms)
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<199)
      SELECT 'ticket'||i,'alpha','manual','i'||i,'first','manual','k'||i,'summary',${"a".repeat(64)},0,'high',1,1,1,'outer'||i,
        CASE WHEN i=1 THEN 'new' ELSE 'root'||i END,1,1 FROM n`;
    yield* sql`INSERT INTO factory_execution_correlations(correlation_id,project_id,request_id,outer_run_id,status,created_at_ms,updated_at_ms)
      SELECT work_item_id,project_id,request_id,workflow_run_id,'running',1,1 FROM factory_work_items WHERE work_item_id<>'ticket'`;
    yield* sql`INSERT INTO factory_feature_children(child_key,feature_id,project_id,ticket_id,revision,ordinal,
      request_id,parent_request_id,workflow_name,ticket_digest,depends_on_json,content_json,status,run_id,created_at_ms,updated_at_ms)
      SELECT work_item_id,work_item_id,project_id,'one',1,0,'child'||request_id,request_id,'build',${"a".repeat(64)},'[]','{}',
        'dispatched',workflow_run_id,1,1 FROM factory_work_items WHERE request_id NOT IN ('root','new')`;
    queries = 0;
    const many = yield* read([
      item,
      ...Array.from({ length: 199 }, (_, i) => ({
        ...item,
        workItemId: WorkItemId.make("ticket" + (i + 1)),
      })),
    ]);
    assert.lengthOf(many, 200);
    assert.deepInclude(
      many.find((op) => op.requestId === "root"),
      { execution: "merged", spendUsd: 0.8, estimatedCharges: 1 },
    );
    assert.deepInclude(
      many.find((op) => op.requestId === "new"),
      { spendIncludedIn: FactoryRequestId.make("root"), spendUsd: 0.4 },
    );
    assert.strictEqual(queries, single);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
it.effect("only a live continuation of the current feature ticket confirms its missing start", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runFactoryMigrations();
    yield* runFactoryFeatureMigrations();
    yield* runFactoryExecutionMigrations();
    yield* runWorkflowCompositionMigrations();
    yield* sql`CREATE TABLE orchestration_v2_projection_runs(run_id TEXT PRIMARY KEY,thread_id TEXT,status TEXT,payload_json TEXT)`;
    yield* sql`INSERT INTO factory_feature_children(child_key,feature_id,project_id,ticket_id,revision,ordinal,
      request_id,parent_request_id,workflow_name,ticket_digest,depends_on_json,content_json,status,start_attempted,created_at_ms,updated_at_ms)
      VALUES ('child','feature','alpha','A',1,0,'first','root','build',${"a".repeat(64)},'[]','{}','planned',1,1,1),
        ('next','feature','alpha','B',1,1,'second','root','build',${"a".repeat(64)},'["A"]','{}','planned',0,1,1)`;
    yield* sql`INSERT INTO factory_workflow_starter_runs(run_id,workflow_name,version,idempotency_key,project_id,status,started_at_ms)
      VALUES ('outer','build',1,'child','alpha','pending',1)`;
    yield* sql`INSERT INTO factory_execution_correlations(correlation_id,project_id,request_id,pm_thread_id,outer_run_id,
      interpreted_run_id,status,created_at_ms,updated_at_ms) VALUES ('corr','alpha','first','first','outer','run','running',1,1)`;
    yield* sql`INSERT INTO factory_dispatch_outbox(dispatch_id,correlation_id,node_id,step_id,attempt_id,
      provider_family,model,status,project_id,request_id,input_digest,thread_id,turn_id,created_at_ms,updated_at_ms)
      VALUES('charge','corr','build','step','run:build','codex','m','dispatched','alpha','first','input','thread','original',1,1)`;
    yield* sql`INSERT INTO factory_attempts(attempt_id,request_id,run_id,step_id,lease_fence,label,updated_at)
      VALUES ('attempt','first','continued','step',1,'Builder',1)`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES ('original','thread','cancelled','{}'),
      ('continued','thread','running',json_object('restartContinuationOfRunId','original','userMessageId','message:restart-continuation:original'))`;
    const feature = {
      id: "feature",
      generation: 0,
      notice: null,
      tickets: [
        { id: "A", title: "First", requestId: "first", revision: 1, state: "unknown" },
        { id: "B", title: "Second", requestId: "second", revision: 1, state: "unknown" },
      ],
    } as const;
    const read = liveFeatureProgress(sql, "alpha", "root", feature);
    const live = yield* read;
    assert.deepInclude(live.tickets[0], {
      state: "building",
      restartAttemptId: FactoryAttemptId.make("attempt"),
    });
    assert.deepInclude(live.tickets[1], { state: "waiting", waitingFor: ["A"] });
    yield* sql`UPDATE factory_feature_children SET revision=2 WHERE ticket_id='A'`;
    assert.strictEqual((yield* read).tickets[0]?.state, "unknown");
    yield* sql`UPDATE factory_feature_children SET revision=1 WHERE ticket_id='A'`;
    yield* sql`UPDATE factory_dispatch_outbox SET turn_id='unrelated'`;
    assert.strictEqual((yield* read).tickets[0]?.state, "unknown");
    yield* sql`UPDATE factory_dispatch_outbox SET turn_id='original'`;
    yield* sql`UPDATE orchestration_v2_projection_runs SET status='interrupted' WHERE run_id='continued'`;
    assert.strictEqual((yield* read).tickets[0]?.state, "unknown");
    yield* sql`UPDATE factory_attempts SET active=0`;
    yield* sql`UPDATE orchestration_v2_projection_runs SET status='completed' WHERE run_id='continued'`;
    assert.deepInclude((yield* read).tickets[0], { state: "building", checkingResult: true });
    yield* sql`UPDATE factory_dispatch_outbox SET status='completed',settled_at_ms=2`;
    assert.deepInclude((yield* read).tickets[0], { state: "building", checkingResult: true });
    assert.deepInclude((yield* read).tickets[1], { state: "waiting", waitingFor: ["A"] });
    yield* sql`UPDATE factory_execution_correlations SET status='completed'`;
    assert.deepInclude((yield* read).tickets[0], { state: "building", checkingResult: true });
    yield* sql`UPDATE factory_execution_correlations SET status='running'`;
    yield* sql`UPDATE orchestration_v2_projection_runs SET status='interrupted' WHERE run_id='continued'`;
    for (const status of ["interrupted", "timed_out"]) {
      yield* sql`UPDATE factory_dispatch_outbox SET status=${status}`;
      assert.deepInclude((yield* read).tickets[0], { state: "failed", restartStopped: true });
    }
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("shows why a run failed while its starter catches up, then offers the restart", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runFactoryMigrations();
    yield* runIntakeMigrations();
    yield* runWorkflowCompositionMigrations();
    yield* runInterpreterMigrations();
    yield* runFactoryExecutionMigrations();
    yield* runFactorySteeringMigrations();
    yield* runOrgPolicyMigrations();
    yield* sql`CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT, project_id TEXT, payload_json TEXT, deleted_at TEXT)`;
    yield* sql`INSERT INTO factory_work_items(work_item_id,project_id,source,incident_key,occurrence_key,trigger_kind,
      idempotency_key,redacted_summary,payload_digest_sha256,redacted_field_count,severity,first_seen_at_ms,
      last_seen_at_ms,occurrence_count,request_id,created_at_ms,updated_at_ms)
      VALUES ('ticket','alpha','manual','incident','first','manual','key','summary',${"a".repeat(64)},0,'high',1,1,1,'root',1,1)`;
    yield* sql`INSERT INTO factory_intake_outbox(outbox_id,work_item_id,project_id,idempotency_key,
      workflow_name,workflow_version,payload_json,status,attempts,claimed_at_ms,created_at_ms,updated_at_ms)
      VALUES ('out','ticket','alpha','key','build',1,'{}','claimed',1,1,1,1)`;
    yield* sql`INSERT INTO factory_workflow_starter_runs(run_id,workflow_name,version,idempotency_key,project_id,status,started_at_ms)
      VALUES ('outer','build',1,'key','alpha','pending',1)`;
    yield* sql`INSERT INTO factory_execution_correlations(correlation_id,project_id,request_id,outer_run_id,
      interpreted_run_id,status,created_at_ms,updated_at_ms) VALUES ('corr','alpha','root','outer','run','running',1,1)`;
    // The interpreter commits its failure before the starter saves the same reason on its receipt.
    const reason = 'Step "build" stopped: The provider turn was stopped before it finished.';
    yield* sql`INSERT INTO factory_interpreter_runs(run_id,project_id,workflow_id,version,canonical_sha256,
      template_pins_json,node_ids_json,definition_snapshot_json,input_json,idempotency_key,status,
      current_node_id,completed_node_ids_json,execution_context_json,failure_reason,pinned_at_ms,started_at_ms,updated_at_ms)
      VALUES ('run','alpha','build',1,${"a".repeat(64)},'[]','["build"]','{}','{}','key',
        'failed','build','[]','{}',${reason},1,1,1)`;
    const item = { projectId: ProjectId.make("alpha"), workItemId: WorkItemId.make("ticket") };
    const owner = readBoardOperations(sql, item.projectId, [item], SteeringAuthorId.make("alice"), [
      [item.projectId, "owner"],
    ]);
    const member = readBoardOperations(sql, item.projectId, [item], SteeringAuthorId.make("bob"));
    const shown = Effect.map(owner, ([op]) => ({
      run: op?.run,
      runError: op?.runError,
      restartable: op?.restartable,
      finishing: op?.finishing,
    }));
    assert.deepStrictEqual(yield* shown, {
      run: "failed",
      runError: reason,
      restartable: null,
      finishing: true,
    });
    const [seen] = yield* member;
    assert.isNull(seen?.runError);
    assert.strictEqual(seen?.finishing, true);

    const changes = yield* (yield* FactoryCoordinator.FactoryCoordinator).openBoardChanges;
    const store = yield* IntakeStorePort;
    yield* sql`UPDATE factory_workflow_starter_runs SET status='failed',error_message=${reason},ended_at_ms=2
      WHERE run_id='outer'`;
    yield* store.markOutboxDispatched({
      outboxId: IntakeOutboxId.make("out"),
      workflowRunId: FactoryRunId.make("outer"),
    });
    const tick = yield* changes.pipe(
      Stream.take(1),
      Stream.runCollect,
      Effect.timeoutOption("1 second"),
      Effect.forkChild,
    );
    yield* TestClock.adjust("1 second");
    assert.deepStrictEqual(yield* Fiber.join(tick), Option.some([{ projectId: item.projectId }]));
    assert.deepStrictEqual(yield* shown, {
      run: "failed",
      runError: reason,
      restartable: "run",
      finishing: undefined,
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      IntakeStore.layer.pipe(
        Layer.provideMerge(FactoryCoordinator.layer),
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  ),
);

it.effect("says an unknown cost was accepted only once an owner accepted it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runFactoryMigrations();
    yield* runIntakeMigrations();
    yield* runWorkflowCompositionMigrations();
    yield* runInterpreterMigrations();
    yield* runFactoryExecutionMigrations();
    yield* runFactorySteeringMigrations();
    yield* runOrgPolicyMigrations();
    yield* sql`CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT, project_id TEXT, payload_json TEXT, deleted_at TEXT)`;
    yield* sql`INSERT INTO factory_work_items(work_item_id,project_id,source,incident_key,occurrence_key,trigger_kind,
      idempotency_key,redacted_summary,payload_digest_sha256,redacted_field_count,severity,first_seen_at_ms,
      last_seen_at_ms,occurrence_count,request_id,created_at_ms,updated_at_ms)
      VALUES ('ticket','alpha','manual','incident','first','manual','key','summary',${"a".repeat(64)},0,'high',1,1,1,'root',1,1)`;
    const error = "Outcome and cost for lost are unconfirmed. Ask the project owner.";
    yield* sql`INSERT INTO factory_intake_outbox(outbox_id,work_item_id,project_id,idempotency_key,
      workflow_name,workflow_version,payload_json,status,attempts,last_error,claimed_at_ms,created_at_ms,updated_at_ms)
      VALUES ('out','ticket','alpha','key','build',1,'{}','claimed',1,${error},1,1,1)`;
    yield* sql`INSERT INTO factory_workflow_starter_runs(run_id,workflow_name,version,idempotency_key,project_id,status,error_message,started_at_ms)
      VALUES ('outer','build',1,'key','alpha','pending',${error},1)`;
    yield* sql`INSERT INTO factory_execution_correlations(correlation_id,project_id,request_id,outer_run_id,
      interpreted_run_id,status,created_at_ms,updated_at_ms) VALUES ('corr','alpha','root','outer','run','running',1,1)`;
    yield* sql`INSERT INTO factory_interpreter_runs(run_id,project_id,workflow_id,version,canonical_sha256,
      template_pins_json,node_ids_json,definition_snapshot_json,input_json,idempotency_key,status,
      current_node_id,completed_node_ids_json,execution_context_json,pinned_at_ms,started_at_ms,updated_at_ms)
      VALUES ('run','alpha','build',1,${"a".repeat(64)},'[]','["build"]','{}','{}','key','running','build','[]','{}',1,1,1)`;
    yield* sql`INSERT INTO factory_dispatch_outbox(dispatch_id,correlation_id,node_id,step_id,attempt_id,
      provider_family,model,status,project_id,request_id,debit_pending,created_at_ms,updated_at_ms)
      VALUES('lost','corr','build','step','run:build','codex','m','dispatched','alpha','root',0,1,1)`;
    const item = { projectId: ProjectId.make("alpha"), workItemId: WorkItemId.make("ticket") };
    const shown = readBoardOperations(sql, item.projectId, [item], SteeringAuthorId.make("alice"), [
      [item.projectId, "owner"],
    ]).pipe(Effect.map(([op]) => op));
    assert.isUndefined((yield* shown)?.costAccepted);
    yield* sql`UPDATE factory_dispatch_outbox SET status='interrupted',settled_at_ms=2`;
    assert.isUndefined((yield* shown)?.costAccepted);
    yield* sql`INSERT INTO factory_dispatch_resolutions(dispatch_id,project_id,request_id,actor_id,reason,outcome,cost_usd,created_at_ms)
      VALUES ('lost','alpha','root','alice','Accepted.','settled_estimate',0.4,3)`;
    const accepted = yield* shown;
    assert.isTrue(accepted?.costAccepted);
    assert.isNull(accepted?.startError);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("shows the builder's open question and when its turn runs out of time", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runFactoryMigrations();
    yield* runIntakeMigrations();
    yield* runWorkflowCompositionMigrations();
    yield* runInterpreterMigrations();
    yield* runFactoryExecutionMigrations();
    yield* runFactorySteeringMigrations();
    yield* runOrgPolicyMigrations();
    yield* sql`CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT, project_id TEXT, payload_json TEXT, deleted_at TEXT)`;
    yield* sql`CREATE TABLE orchestration_v2_projection_runtime_requests(runtime_request_id TEXT, thread_id TEXT, kind TEXT, status TEXT, created_at TEXT, resolved_at TEXT, payload_json TEXT)`;
    yield* sql`CREATE TABLE orchestration_v2_projection_turn_items(thread_id TEXT, type TEXT, status TEXT, updated_at TEXT, payload_json TEXT)`;
    yield* sql`CREATE TABLE orchestration_v2_projection_runs(run_id TEXT, thread_id TEXT, requested_at TEXT, completed_at TEXT, payload_json TEXT)`;
    yield* sql`CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY, aggregate_kind TEXT, stream_id TEXT, occurred_at TEXT, command_id TEXT, application_event_version INTEGER NOT NULL DEFAULT 1)`;
    yield* sql`INSERT INTO factory_work_items(work_item_id,project_id,source,incident_key,occurrence_key,trigger_kind,
      idempotency_key,redacted_summary,payload_digest_sha256,redacted_field_count,severity,first_seen_at_ms,
      last_seen_at_ms,occurrence_count,request_id,created_at_ms,updated_at_ms)
      VALUES ('ticket','alpha','manual','incident','first','manual','key','summary',${"a".repeat(64)},0,'high',1,1,1,'root',1,1)`;
    yield* sql`INSERT INTO factory_intake_outbox(outbox_id,work_item_id,project_id,idempotency_key,
      workflow_name,workflow_version,payload_json,status,attempts,claimed_at_ms,created_at_ms,updated_at_ms)
      VALUES ('out','ticket','alpha','key','build',1,'{}','claimed',1,1,1,1)`;
    yield* sql`INSERT INTO factory_workflow_starter_runs(run_id,workflow_name,version,idempotency_key,project_id,status,started_at_ms)
      VALUES ('outer','build',1,'key','alpha','pending',1)`;
    yield* sql`INSERT INTO factory_execution_correlations(correlation_id,project_id,request_id,outer_run_id,
      interpreted_run_id,status,created_at_ms,updated_at_ms) VALUES ('corr','alpha','root','outer','run','running',1,1)`;
    yield* sql`INSERT INTO factory_interpreter_runs(run_id,project_id,workflow_id,version,canonical_sha256,
      template_pins_json,node_ids_json,definition_snapshot_json,input_json,idempotency_key,status,
      current_node_id,completed_node_ids_json,execution_context_json,pinned_at_ms,started_at_ms,updated_at_ms)
      VALUES ('run','alpha','build',1,${"a".repeat(64)},'[]','["build"]',
        '{"nodes":[{"nodeId":"build","budget":{"maxDurationMs":600000}}]}','{}','key',
        'running','build','[]','{}',1,1,1)`;
    const startedAtMs = 4_000_000_000_000;
    yield* sql`INSERT INTO factory_dispatch_outbox(dispatch_id,correlation_id,node_id,step_id,attempt_id,
      provider_family,model,status,project_id,request_id,thread_id,turn_id,created_at_ms,updated_at_ms)
      VALUES('d','corr','build','step','run:build','codex','m','dispatched','alpha','root','builder','turn',${startedAtMs},1)`;
    yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests VALUES
      ('q','builder','user_input','pending','2096-10-02T07:07:00.000Z',NULL,'{"responseCapability":{"type":"live"}}'),
      ('approval','builder','command','pending','2096-10-02T07:06:00.000Z',NULL,'{}')`;
    const item = { projectId: ProjectId.make("alpha"), workItemId: WorkItemId.make("ticket") };
    const question = readBoardOperations(sql, item.projectId, [item]).pipe(
      Effect.map(([op]) => op?.question),
    );
    const asked = { threadId: "builder", askedAtMs: Date.parse("2096-10-02T07:07:00.000Z") };
    const answerByMs = asked.askedAtMs + ANSWER_LIMIT_MS;
    const remindAtMs = answerByMs - 10 * 60_000;
    assert.deepStrictEqual((yield* question) as unknown, { ...asked, answerByMs, remindAtMs });
    const setMode = (mode: string) => sql`INSERT INTO factory_steering_control_changes
      (mode,previous_mode,set_by,role,reason,set_at) VALUES (${mode},'open','owner','owner','test','now')`;
    yield* setMode("freeze");
    assert.deepStrictEqual((yield* question) as unknown, { ...asked, answerByMs });
    yield* setMode("open");
    // Older than this server process: a restart ended the working limit, not the answer limit.
    yield* sql`UPDATE factory_dispatch_outbox SET created_at_ms=1`;
    assert.deepStrictEqual((yield* question) as unknown, { ...asked, answerByMs, remindAtMs });
    // A question the builder works past ends with the turn, so a continued turn promises no time.
    yield* sql`UPDATE orchestration_v2_projection_runtime_requests SET payload_json=
      '{"responseCapability":{"type":"message"},"nativeRequestRef":{"nativeId":"async:q"}}' WHERE kind='user_input'`;
    assert.deepStrictEqual((yield* question) as unknown, asked);
    yield* sql`UPDATE factory_dispatch_outbox SET created_at_ms=${startedAtMs}`;
    assert.deepStrictEqual((yield* question) as unknown, {
      ...asked,
      answerByMs: startedAtMs + 600_000,
    });
    yield* sql`UPDATE orchestration_v2_projection_runtime_requests SET status='resolved'`;
    assert.isUndefined(yield* question);
    yield* sql`UPDATE orchestration_v2_projection_runtime_requests SET status='pending'`;

    // What a request behind this build is told. A feature asks through its tickets' requests.
    yield* runFactoryFeatureMigrations();
    const alpha = item.projectId;
    const behind = Effect.fn(function* (projectId: ProjectId, requestId: string) {
      const { questionOf } = yield* snapshot(sql, alpha, [item]);
      const statements: Statement.Statement<unknown>[] = [];
      const found = yield* questionOf(projectId, FactoryRequestId.make(requestId)).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          statements.push(statement);
          return Effect.succeed(statement);
        }),
      );
      return { threadId: found?.threadId, statements };
    });
    assert.deepStrictEqual((yield* behind(alpha, "root")) as unknown, {
      threadId: "builder",
      statements: [],
    });
    assert.isUndefined((yield* behind(alpha, "someone-else")).threadId);
    assert.isUndefined((yield* behind(ProjectId.make("beta"), "root")).threadId);
    yield* sql`INSERT INTO factory_feature_runs(feature_id,project_id,request_id,plan_json,active_run_id,base_sha,selected)
      VALUES ('feature','alpha','feature-root','[]','feature-run','base',1)`;
    yield* sql`INSERT INTO factory_feature_children(child_key,feature_id,project_id,ticket_id,revision,ordinal,
      request_id,workflow_name,ticket_digest,depends_on_json,content_json,status,run_id,created_at_ms,updated_at_ms)
      VALUES ('child','feature','alpha','one',1,0,'root','build',${"a".repeat(64)},'[]','{}','dispatched','outer',1,1)`;
    const feature = yield* behind(alpha, "feature-root");
    assert.strictEqual(feature.threadId, "builder");
    assert.lengthOf(feature.statements, 1);
    const plan = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN ${feature.statements[0]!}`;
    const steps = plan.map((row) => row.detail);
    assert.isTrue(
      steps.every((step) => step.startsWith("SEARCH")),
      steps.join("\n"),
    );

    yield* sql`UPDATE factory_dispatch_outbox SET status='interrupted',settled_at_ms=2`;
    assert.isUndefined(yield* question);
    assert.deepStrictEqual(yield* behind(alpha, "feature-root"), {
      threadId: undefined,
      statements: [],
    });
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
