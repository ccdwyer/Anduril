// oxlint-disable effecttsgo/node-builtin-import -- Exercise offline recovery against a disposable migrated SQLite home.
import * as NodeChildProcess from "node:child_process";
import { restoredFolder } from "@t3tools/shared/path";
import { checkRepository } from "./RepositoryIdentity.ts";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as BudgetTracker from "../../org/budgets/BudgetTracker.ts";
import * as RunOutcomeLedger from "../../org/budgets/RunOutcomeLedger.ts";
import * as Meter from "../../execution/ProviderMeteredDispatcher.ts";
import * as Ledger from "../../execution/ExecutionLedgerStore.ts";
import * as JobStore from "../../distributed/JobStore.ts";
import { readOpenChecks } from "../../distributed/PausedChecks.ts";
import { localUndoView } from "../../execution/LocalDelivery.ts";
import { detachedReason } from "../../execution/RestoredCandidate.ts";
import { retryCheck } from "../../verification/ProjectChecks.ts";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { backupHome, restoreHome } from "./PortableBackup.ts";
import { recoverHome } from "./RecoverHome.ts";

import { fixture } from "./RecoveryFixture.ts";
it.effect("warns at backup and refuses recovery for either stored external queue state", () =>
  Effect.gen(function* () {
    const { root, db, target } = yield* fixture;
    for (const external of [1, 2]) {
      db.prepare("UPDATE factory_queue_authority SET external=?").run(external);
      const backup = yield* backupHome(root);
      assert.isTrue(backup.externalQueue);
      yield* restoreHome(backup.file, target + external);
      const err = yield* Effect.flip(recoverHome(target + external));
      assert.match(err.message, /separate job queue/);
      assert.isTrue(
        NodeFS.statSync(NodePath.join(target + external, "userdata/statev2.sqlite")).isDirectory(),
      );
    }
  }),
);

it.effect(
  "retries interrupted publication, rotates authority, pauses builds and leaves interrupted sends ambiguous",
  () =>
    Effect.gen(function* () {
      const { root, db, target } = yield* fixture;
      db.exec(`INSERT INTO factory_builds_switches VALUES ('server',1,'operator',0);
 INSERT INTO factory_steering_effects(effect_key,effect_type,request_id,step_id,attempt_id,intent_revision,fence_json,payload_json,state,claim,claimed_at)
 VALUES ('send','test','request','step','attempt',1,'{}','{}','claimed',1,'now');
 INSERT INTO factory_steering_turn_ends(attempt_id,turn_epoch,ended_at,continuation) VALUES('attempt',1,'now','starting');
 INSERT INTO factory_distributed_jobs(job_id,project_id,request_id,run_id,step_id,action_id,content_sha256,revision,capability,version,timeout_ms,state,deadline_ms,created_at_ms,updated_at_ms)
 VALUES ('job','project','request','run','step','action','hash','rev','cap',1,1000,'queued',1000,0,0);`);
      const backup = yield* backupHome(root);
      assert.isFalse(backup.externalQueue);
      yield* restoreHome(backup.file, target);
      NodeFS.renameSync(NodePath.join(target, "userdata"), NodePath.join(target, "recovery-hold"));
      yield* recoverHome(target);
      assert.match((yield* Effect.flip(recoverHome(target))).message, /already been recovered/);
      const state = NodePath.join(target, "userdata");
      assert.strictEqual(
        NodeFS.statSync(NodePath.join(state, "factory-worker-signing.key")).mode & 0o777,
        0o600,
      );
      const copy = new NodeSqlite.DatabaseSync(NodePath.join(state, "statev2.sqlite"), {
        readOnly: true,
      });
      try {
        assert.notEqual(
          copy.prepare("SELECT owner FROM factory_queue_authority").get()?.owner,
          db.prepare("SELECT owner FROM factory_queue_authority").get()?.owner,
        );
        assert.strictEqual(
          copy.prepare("SELECT enabled FROM factory_builds_switches").get()?.enabled,
          0,
        );
        assert.strictEqual(
          copy.prepare("SELECT state FROM factory_distributed_jobs").get()?.state,
          "cancelled",
        );
        assert.strictEqual(
          copy.prepare("SELECT continuation FROM factory_steering_turn_ends").get()?.continuation,
          null,
        );
        assert.strictEqual(
          copy
            .prepare("SELECT state FROM factory_steering_effects WHERE idempotent_retry='rejected'")
            .get()?.state,
          "ambiguous",
        );
      } finally {
        copy.close();
      }
    }),
);

// Enumerate even passive tables so a new source of work cannot silently bypass review.
const decisions = {
  "Forget access, pairings, owner roles and device sessions": `
    auth_connect_devices
    auth_pairing_links
    auth_sessions
    peer_environment_links
    factory_setup_grants
    factory_project_invitations
    factory_fleet_worker_credentials
    factory_fleet_wipe_credentials
    factory_org_active_cred_sessions
    factory_live_viewing_media_grants
    factory_project_memberships
    factory_source_identity_links
    factory_project_principals
    factory_collab_presence
    factory_live_viewing_run_viewers
    factory_mobile_install_links
    factory_computer_setup
    issue_tracker_bindings
    issue_tracker_accounts
  `,
  "Detach projects, disable builds, live viewing, automatic approval and intake polling": `
    projection_projects
    projection_threads
    factory_builds_switches
    factory_ideation_sessions
    factory_live_viewing_project_settings
    factory_plugin_project_bindings
    factory_intake_cursors
    factory_trusted_actions
    factory_team_configs
    task_folders
    pending_settle_scripts
  `,
  "Clear worker placement, release slots and leases, cancel distributed work and rekey local queue": `
    factory_builder_choices
    factory_builder_reports
    factory_request_affinity
    factory_remote_check_routes
    factory_fleet_workers
    factory_fleet_leases
    factory_scheduler_slots
    factory_scheduler_queue
    factory_concurrency_slot_waiters
    factory_concurrency_requests
    factory_workflow_slot_transfers
    factory_distributed_jobs
    factory_queue_authority
  `,
  "Fail intake and work in flight, interrupt dispatch, preserve waiting gates without a wakeup": `
    factory_intake_outbox
    factory_dispatch_outbox
    factory_approval_wakeups
    factory_execution_correlations
    factory_interpreter_runs
    factory_workflow_calls
    factory_workflow_detached_tasks
    factory_workflow_starter_runs
    factory_attempts
    factory_team_requests
    factory_team_tasks
    factory_revert_operations
  `,
  "Retire feature progression, cut off verification and archive historical candidate paths": `
    factory_feature_runs
    factory_feature_children
    factory_feature_advance_holds
    factory_verify_head_runs
    factory_project_checks
    factory_candidate_jobs
    factory_candidate_job_history
  `,
  "Withdraw steering, end continuations and holds, mark uncertain sends ambiguous": `
    factory_steering_commands
    factory_preview_cards
    factory_steering_control_changes
    factory_steering_turn_ends
    factory_steering_stop_holds
    factory_steering_holds
    factory_steering_effects
    factory_steering_revision_followups
    factory_steering_stops
    factory_steering_frozen_effects
  `,
  "Disable notifications and schedules, discard pending webhooks and launch notices": `
    factory_notification_events
    factory_notification_policies
    scheduled_tasks
    scheduled_task_webhook_pending
    launch_notices
  `,
  "Cancel effects and live turns, dispose child completions, sever provider bindings": `
    provider_session_runtime
    provider_auto_update_releases
    projection_thread_sessions
    orchestration_v2_projection_provider_session_bindings
    orchestration_v2_thread_launch_workflows
    orchestration_v2_projection_threads
    orchestration_v2_projection_provider_threads
    orchestration_v2_projection_provider_sessions
    orchestration_v2_effect_outbox
    orchestration_v2_projection_runs
    orchestration_v2_projection_run_attempts
    orchestration_v2_projection_provider_turns
    orchestration_v2_projection_nodes
    orchestration_v2_projection_turn_items
    orchestration_v2_projection_subagents
    orchestration_v2_projection_runtime_requests
  `,
  "End general workflows, remove hooks, messages, waits, triggers and pool places": `
    workflow_runs
    workflow_steps
    workflow_hooks
    workflow_mail
    workflow_pool_places
    workflow_triggers
    workflow_waits
  `,
  "Keep history, content, configuration and indexes without independent dispatch": `
    agent_feedback
    factory_audit_log
    factory_backup_manifests
    factory_bugfix_proofs
    factory_builds_cancelled_jobs
    factory_canary_rollouts
    factory_canary_verdicts
    factory_candidate_manifests
    factory_candidate_verifier_presets
    factory_check_comparisons
    factory_checkpoint_restores
    factory_checkpoints
    factory_collab_events
    factory_collab_private
    factory_collab_shared
    factory_compatibility_matrix_rows
    factory_deletion_tombstones
    factory_deployment_provider_flags
    factory_dispatch_resolutions
    factory_distributed_events
    factory_distributed_reviews
    factory_distributed_snapshots
    factory_distributed_subscriptions
    factory_dry_run_records
    factory_emitters
    factory_error_watch_drafts
    factory_error_watch_events
    factory_error_watch_incidents
    factory_error_watch_links
    factory_eval_split_manifests
    factory_eval_split_members
    factory_events
    factory_evidence_artifacts
    factory_evidence_criteria
    factory_evidence_verdicts
    factory_failure_cluster_runs
    factory_failure_clusters
    factory_feature_integration_heads
    factory_feature_integrations
    factory_fleet_lease_fences
    factory_fleet_request_step_fences
    factory_fleet_revocations
    factory_ideation_engineer_notes
    factory_ideation_questions
    factory_ideation_rounds
    factory_ideation_versions
    factory_improvement_proposals
    factory_ingest_backlog
    factory_ingest_cursor
    factory_ingest_quarantine
    factory_intake_settlements
    factory_intake_webhook_receipts
    factory_interpreter_checkpoints
    factory_interpreter_fanout_joins
    factory_interpreter_local_actions
    factory_interpreter_step_budgets
    factory_item_state
    factory_legal_holds
    factory_lesson_deliveries
    factory_lesson_observations
    factory_lessons
    factory_live_viewing_revocation_log
    factory_member_cap_history
    factory_member_settings
    factory_memory_decisions
    factory_memory_fts
    factory_memory_fts_config
    factory_memory_fts_content
    factory_memory_fts_data
    factory_memory_fts_docsize
    factory_memory_fts_idx
    factory_memory_project_settings
    factory_memory_purge_log
    factory_memory_revisions
    factory_mobile_artifacts
    factory_mobile_deliveries
    factory_mobile_device_receipts
    factory_model_prices
    factory_offline_eval_case_pairs
    factory_offline_eval_runs
    factory_operator_alerts
    factory_org_budget_events
    factory_org_credential_revocations
    factory_org_credential_versions
    factory_org_project_budgets
    factory_org_project_policy_overrides
    factory_org_request_budgets
    factory_org_role_policies
    factory_paused_checks
    factory_placement_history
    factory_plugins
    factory_project_admissions
    factory_project_judgments
    factory_project_results
    factory_projections
    factory_promotion_outcome_reports
    factory_prompt_run_pins
    factory_prompt_template_versions
    factory_proposal_owner_decisions
    factory_provider_qualifications
    factory_repair_findings
    factory_request_project_map
    factory_request_secrets
    factory_requests
    factory_restore_reconciliation_queue
    factory_restore_recovery_state
    factory_retention_policies
    factory_run_outcomes
    factory_screenshot_annotations
    factory_second_reviews
    factory_session_launches
    factory_setup_grant_uses
    factory_snapshot_project_config
    factory_snapshot_run_usage
    factory_snapshots
    factory_source_closures
    factory_source_events
    factory_source_open_attempts
    factory_source_request_links
    factory_source_revisions
    factory_source_threads
    factory_steering_action_items
    factory_steering_action_scan
    factory_steering_actors
    factory_steering_agent_sends
    factory_steering_answers
    factory_steering_application_actions
    factory_steering_applications
    factory_steering_attempt_first_turns
    factory_steering_blind_periods
    factory_steering_blocked_escalations
    factory_steering_citations
    factory_steering_classifications
    factory_steering_claude_ties
    factory_steering_continuations
    factory_steering_control_seen
    factory_steering_decisions
    factory_steering_delivery_revisions
    factory_steering_emitters
    factory_steering_late_receipts
    factory_steering_publish_calls
    factory_steering_revisions
    factory_steering_schedule_refusals
    factory_steering_stop_in_flight
    factory_steering_template_uses
    factory_steering_unbound_at_close
    factory_steering_unheld_gaps
    factory_steering_unheld_runs
    factory_steering_unheld_scan
    factory_steering_unheld_seen
    factory_steering_unheld_sends
    factory_steering_verifications
    factory_steering_window_closes
    factory_stock_threads
    factory_thread_cleanup_log
    factory_thread_roles
    factory_thread_spawners
    factory_threads
    factory_turns
    factory_upgrade_journal
    factory_work_items
    factory_workflow_budgets
    factory_workflow_definitions
    factory_workflow_drafts
    factory_workflow_pointer_audit
    factory_workflow_published_pointers
    home_widgets
    layout_command_approvals
    mcp_app_model_context
    orchestration_command_receipts
    orchestration_events
    orchestration_v2_command_receipts
    orchestration_v2_events
    orchestration_v2_legacy_imports
    orchestration_v2_message_cjk_search
    orchestration_v2_message_cjk_search_config
    orchestration_v2_message_cjk_search_data
    orchestration_v2_message_cjk_search_docsize
    orchestration_v2_message_cjk_search_idx
    orchestration_v2_message_search
    orchestration_v2_message_search_config
    orchestration_v2_message_search_data
    orchestration_v2_message_search_docsize
    orchestration_v2_message_search_idx
    orchestration_v2_projection_checkpoint_scopes
    orchestration_v2_projection_checkpoints
    orchestration_v2_projection_context_handoffs
    orchestration_v2_projection_context_transfers
    orchestration_v2_projection_messages
    orchestration_v2_projection_metadata
    orchestration_v2_projection_plans
    orchestration_v2_projection_thread_item_counts
    orchestration_v2_projection_turn_item_counts
    orchestration_v2_projection_turn_item_ordinal_buckets
    orchestration_v2_turn_item_positions
    projection_thread_messages
    projection_thread_pull_requests
    pull_request_files_viewed
    pull_request_review_guides
    scheduled_task_webhook_deliveries
    scheduled_task_webhook_relay_deliveries
    scheduled_task_webhook_replay_keys
    workflow_marks
    workflow_opened_run_receipts
    workflow_run_references
    workflow_run_result_previews
    workflow_signals
    workflow_store
  `,
};
it.effect("has an explicit recovery decision for every migrated table", () =>
  Effect.gen(function* () {
    const { db } = yield* fixture;
    const actual = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '%migrations' AND name!='sqlite_sequence' ORDER BY name",
      )
      .all()
      .map((row) => row.name);
    assert.deepEqual(
      Object.values(decisions)
        .flatMap((group) => group.trim().split(/\s+/))
        .toSorted(),
      actual,
    );
  }),
);

it.effect(
  "keeps a candidate as history while review, retries and cleanup cannot use an existing old checkout",
  () =>
    Effect.gen(function* () {
      const { root, db, target } = yield* fixture;
      const offer = {
        workerId: "runner",
        slots: 1,
        actions: [
          {
            projectId: "project",
            actionId: "test",
            version: 1,
            contentSha256: "0".repeat(64),
            capabilities: ["lint"],
          },
        ],
      };
      const old = NodePath.join(root, "checkout");
      NodeFS.mkdirSync(old);
      const canary = NodePath.join(old, "untouched");
      NodeFS.writeFileSync(canary, "safe");
      db.prepare(`INSERT INTO factory_execution_correlations
 (correlation_id,project_id,request_id,status,created_at_ms,updated_at_ms,repo_path,worktree_root,workspace_path,pending_delivery)
 VALUES ('corr','project','request','waiting_approval',1,1,?,?,?,'create')`).run(old, old, old);
      db.prepare(`INSERT INTO factory_candidate_manifests
 (candidate_id,correlation_id,project_id,request_id,run_id,step_id,attempt_id,worker_id,lease_id,lease_fence,base_sha,head_sha,branch_name,workspace_path,build_id,build_digest,changed_paths_json,status,created_at_ms)
 VALUES ('candidate','corr','project','request','run','step','attempt','worker','lease',1,'base','head','branch',?,'build','digest','[]','committed',1)`).run(
        old,
      );
      db.exec(`UPDATE factory_candidate_jobs SET status='verified';
      INSERT INTO factory_workflow_starter_runs(run_id,workflow_name,version,idempotency_key,status,started_at_ms)
        VALUES ('outer','build',1,'first','running',1);
      INSERT INTO factory_interpreter_runs(run_id,project_id,workflow_id,version,canonical_sha256,template_pins_json,node_ids_json,definition_snapshot_json,input_json,idempotency_key,status,completed_node_ids_json,execution_context_json,pinned_at_ms,started_at_ms,updated_at_ms,pending_decision_id)
        VALUES('run','project','build',1,hex(zeroblob(32)),'[]','[]','{}','{}','first','waiting_approval','[]','{}',1,1,1,'decision');
      INSERT INTO factory_interpreter_runs(run_id,project_id,workflow_id,version,canonical_sha256,template_pins_json,node_ids_json,definition_snapshot_json,input_json,idempotency_key,status,current_node_id,completed_node_ids_json,execution_context_json,pinned_at_ms,started_at_ms,updated_at_ms)
        VALUES('paused','project','build',1,hex(zeroblob(32)),'[]','[]','{}','{}','second','running','check','[]','{}',1,1,1);
      INSERT INTO factory_paused_checks(run_id,node_id,project_id,request_id,action_id,revision,attempt,message,paused_at_ms,ends_at_ms)
        VALUES('paused','check','project','waiting','test','head',1,'did not run',1,9999999999999);
      INSERT INTO factory_interpreter_runs(run_id,project_id,workflow_id,version,canonical_sha256,template_pins_json,node_ids_json,definition_snapshot_json,input_json,idempotency_key,status,current_node_id,completed_node_ids_json,execution_context_json,pinned_at_ms,started_at_ms,updated_at_ms)
        VALUES('pressed','project','build',1,hex(zeroblob(32)),'[]','[]','{}','{}','third','running','check','[]','{}',1,1,1);
      INSERT INTO factory_paused_checks(run_id,node_id,project_id,request_id,action_id,revision,attempt,presses,message,paused_at_ms,ends_at_ms)
        VALUES('pressed','check','project','pressed','test','head',2,1,'did not run',NULL,9999999999999);
      INSERT INTO factory_approval_wakeups(wakeup_id,decision_id,correlation_id,interpreted_run_id,gate_id,intent_revision,status,created_at_ms)
        VALUES('press','check:pressed:check:1','corr','pressed','check:check',1,'pending',1);
      INSERT INTO factory_distributed_jobs(job_id,project_id,request_id,run_id,step_id,action_id,content_sha256,revision,capability,version,timeout_ms,state,deadline_ms,created_at_ms,updated_at_ms)
        VALUES('${"2".repeat(64)}','project','pressed','pressed','check#2','test',hex(zeroblob(32)),hex(zeroblob(20)),'lint',1,30000,'queued',9999999999999,1,1);
      INSERT INTO factory_steering_decisions(decision_id,card_json,state,opened_at) VALUES('decision','{}','open','now');
      UPDATE factory_execution_correlations SET outer_run_id='outer',interpreted_run_id='run';
      INSERT INTO factory_execution_correlations(correlation_id,project_id,request_id,status,created_at_ms,updated_at_ms,base_branch,base_sha,landed_base_sha,merge_commit_sha,intent_revision,local_delivery)
        VALUES('undo','project','done','merged',1,1,'main','base','base','head',1,'{"repoPath":"old","baseBranch":"main","baseSha":"base","headSha":"head","decisionId":"old","candidateId":"old","buildId":"old","revision":1,"undo":{"baseSha":"head","headSha":"undo","completed":true}}');`);
      const backup = yield* backupHome(root);
      yield* restoreHome(backup.file, target);
      yield* recoverHome(target);
      const filename = NodePath.join(target, "userdata/statev2.sqlite");
      const sqlite = NodeSqliteClient.layer({ filename });
      yield* Effect.gen(function* () {
        const ledger = yield* Ledger.ExecutionLedgerStore;
        const sql = yield* SqlClient.SqlClient;
        const original = yield* sql`SELECT workspace_path FROM factory_candidate_manifests`;
        assert.equal(original[0]?.workspace_path, old);
        const corr = Option.getOrThrow(yield* ledger.getCorrelationById("corr"));
        assert.equal(corr.status, "failed");
        const [starter] =
          yield* sql`SELECT status,error_message FROM factory_workflow_starter_runs`;
        assert.deepEqual({ ...starter }, { status: "failed", error_message: detachedReason });
        assert.strictEqual((yield* readOpenChecks(sql, ["paused", "pressed"])).size, 0);
        // The check someone ran again on the old computer never starts from the copy.
        assert.isNull(yield* JobStore.claim(offer));
        assert.isEmpty(
          yield* sql`SELECT 1 FROM factory_approval_wakeups WHERE status IN ('pending','claimed')`,
        );
        const [run] = yield* sql`SELECT status FROM factory_interpreter_runs WHERE run_id='run'`;
        assert.equal(run?.status, "failed");
        const undo = Option.getOrThrow(yield* ledger.getCorrelationById("undo"));
        assert.isTrue(undo.localDelivery);
        assert.isTrue((yield* localUndoView(sql, undo)).completed);
        assert.isNull(corr.workspacePath);
        assert.isNull(corr.repoPath);
        assert.isNull(corr.worktreeRoot);
        assert.isNull(corr.pendingDelivery);
        for (const candidate of [
          yield* ledger.getLatestCandidateManifest("corr"),
          yield* ledger.getCandidateManifestById("candidate"),
        ]) {
          const path = Option.getOrThrow(candidate).workspacePath;
          assert.notEqual(path, old);
          assert.throws(() => NodeFS.mkdirSync(path, { recursive: true }));
        }
        const job = yield* ledger.getCandidateVerification("candidate");
        assert.equal(job?.status, "blocked");
        assert.equal(job?.detail, detachedReason);
        assert.deepEqual(yield* retryCheck(sql, "candidate", "test"), []);
        assert.equal((yield* ledger.getCandidateVerification("candidate"))?.status, "blocked");
      }).pipe(Effect.provide(Layer.mergeAll(sqlite, Ledger.layer.pipe(Layer.provide(sqlite)))));
      const source = NodeSqliteClient.layer({
        filename: NodePath.join(root, "userdata/statev2.sqlite"),
      });
      const claimed = yield* JobStore.claim(offer).pipe(Effect.provide(source));
      assert.strictEqual(claimed?.job.jobId, "2".repeat(64));
      assert.equal(NodeFS.readFileSync(canary, "utf8"), "safe");
      db.exec(
        "INSERT INTO factory_candidate_job_history(candidate_id,status,rerun_command_id,rerun_by,rerun_at_ms) VALUES('other','blocked','restore:candidate','system:restore',1)",
      );
      const conflicting = yield* backupHome(root);
      yield* restoreHome(conflicting.file, target + "-conflict");
      const failure = yield* Effect.flip(recoverHome(target + "-conflict"));
      assert.include(failure.message, "conflicting build history marker");
      assert.isTrue(
        NodeFS.statSync(
          NodePath.join(target + "-conflict", "userdata/statev2.sqlite"),
        ).isDirectory(),
      );
    }),
);

it.effect("rechecks the held bytes and leaves the original hold unchanged on damage", () =>
  Effect.gen(function* () {
    const { root, target } = yield* fixture;
    const backup = yield* backupHome(root);
    yield* restoreHome(backup.file, target);
    const bundle = NodePath.join(target, "userdata/statev2.sqlite");
    const db = NodePath.join(bundle, "db.sqlite");
    NodeFS.appendFileSync(db, "damage");
    const before = NodeFS.statSync(db);
    assert.match((yield* Effect.flip(recoverHome(target))).message, /damaged/);
    assert.deepEqual(NodeFS.readdirSync(target), ["userdata"]);
    assert.isTrue(NodeFS.statSync(bundle).isDirectory());
    assert.equal(NodeFS.statSync(db).ino, before.ino);
  }),
);

it.effect(
  "recovers waiting requests without a queue owner, and lets an owner settle a paid turn without contacting its provider",
  () =>
    Effect.gen(function* () {
      const { root, db, target } = yield* fixture;
      db.exec(`DELETE FROM factory_queue_authority;
 INSERT INTO factory_concurrency_requests(request_id,project_id,requester_id,title,queue_order,state,wait_id,waiting_reason,waiting_for_json,wait_run_id,wait_step_id,wait_unblocker,wait_opened_at_ms,enqueued_at_ms,updated_at_ms)
 VALUES ('request','project','member','Build',1,'waiting','wait','busy','[]','r','s','u',1,1,1);
 INSERT INTO factory_member_settings(project_id,actor_id,max_cost_usd) VALUES('project','member',5);
 INSERT INTO factory_dispatch_outbox(dispatch_id,correlation_id,node_id,step_id,attempt_id,provider_family,model,thread_id,turn_id,status,created_at_ms,updated_at_ms,project_id,request_id,input_digest,billing_actor_id)
 VALUES('dispatch','corr','node','step','attempt','claude','claude-opus-5-5','thread','turn','dispatched',1,1,'project','request','input','member');`);
      NodeFS.writeFileSync(
        NodePath.join(root, "userdata/settings.json"),
        JSON.stringify({
          environmentName: "Shop",
          guestSharingEnabled: true,
          observability: { otlpLogsUrl: "https://example.invalid" },
          projectAutoPullOverrides: { project: true },
          autoResumeLimitedThreads: true,
        }),
      );
      const backup = yield* backupHome(root);
      assert.isFalse(backup.externalQueue);
      yield* restoreHome(backup.file, target);
      yield* recoverHome(target);
      const settings = NodeFS.readFileSync(NodePath.join(target, "userdata/settings.json"), "utf8");
      assert.include(settings, '"environmentName":"Shop"');
      assert.include(settings, '"guestSharingEnabled":false');
      assert.include(settings, '"autoResumeLimitedThreads":false');
      assert.notInclude(settings, "example.invalid");
      assert.notInclude(settings, "projectAutoPullOverrides");
      const sqlite = NodeSqliteClient.layer({
        filename: NodePath.join(target, "userdata/statev2.sqlite"),
      });
      const shared = Layer.mergeAll(
        Ledger.layer,
        BudgetTracker.layer.pipe(Layer.provide(RunOutcomeLedger.layer)),
      ).pipe(Layer.provideMerge(sqlite));
      let calls = 0;
      const contact = () =>
        Effect.sync(() => {
          calls++;
          throw new Error("Unexpected call");
        });
      const transport = Layer.succeed(Meter.AgentTurnTransportPort, {
        dispatchTurn: contact,
        readAcceptedTurn: contact,
        findReservation: contact,
      });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const [request] = yield* sql`SELECT * FROM factory_concurrency_requests`;
        assert.equal(request?.state, "released");
        for (const key of Object.keys(request ?? {}).filter((key) => key.startsWith("wait")))
          assert.isNull(request?.[key]);
        const dispatcher = yield* Meter.ProviderMeteredDispatcher;
        const hold = () => Ledger.readMemberBudgetHold(sql, "project", "member");
        yield* dispatcher.reconcileDispatches();
        assert.equal(yield* hold(), "pending");
        const resolution = yield* dispatcher.settleUnresolvedDispatch({
          dispatchId: "dispatch",
          actorId: "owner",
          reason: "Old computer permanently off",
        });
        assert.equal(resolution.outcome, "settled_estimate");
        assert.isAbove(resolution.costUsd, 0);
        assert.isNull(yield* hold());
        assert.equal(calls, 0);
      }).pipe(
        Effect.provide(Meter.layer.pipe(Layer.provideMerge(Layer.mergeAll(shared, transport)))),
      );
    }),
);

it.effect(
  "requires explicit consent to replace a restored repository and warns about local-only work",
  () =>
    Effect.gen(function* () {
      const { root, db, target } = yield* fixture;
      const repo = NodePath.join(root, "Shop");
      NodeFS.mkdirSync(repo);
      const git = (...args: string[]) =>
        NodeChildProcess.execFileSync(
          "git",
          [
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@invalid",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "core.hooksPath=" + NodeOS.devNull,
            ...args,
          ],
          {
            cwd: repo,
            env: {
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_CONFIG_GLOBAL: NodeOS.devNull,
              PATH: process.env.PATH,
            },
          },
        )
          .toString()
          .trim();
      git("init", "-q", "-b", "main");
      git("commit", "-q", "--allow-empty", "-m", "first");
      git("commit", "-q", "--allow-empty", "-m", "base");
      const base = git("rev-parse", "HEAD");
      db.prepare(
        "INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at) VALUES('p','Shop',?,'[]','now','now')",
      ).run(repo);
      db.exec(
        "INSERT INTO factory_plugins VALUES('factory.workspace.repository','1','action','[]','[]','{}',0)",
      );
      db.prepare(
        "INSERT INTO factory_plugin_project_bindings(project_id,plugin_name,config_json,secret_bindings_json,updated_at_ms) VALUES('p','factory.workspace.repository',?,'{}',1)",
      ).run(JSON.stringify({ repoPath: repo, baseBranch: "main" }));
      const recover = Effect.fnUntraced(function* (name: string) {
        const backup = yield* backupHome(root);
        yield* restoreHome(backup.file, target + name);
        yield* recoverHome(target + name);
        const copy = new NodeSqlite.DatabaseSync(
          NodePath.join(target + name, "userdata/statev2.sqlite"),
          { readOnly: true },
        );
        try {
          return String(
            copy.prepare("SELECT workspace_root FROM projection_projects").get()?.workspace_root,
          );
        } finally {
          copy.close();
        }
      });
      const warnings = Effect.fnUntraced(function* () {
        return (yield* backupHome(root)).repositoryWarnings;
      });
      assert.deepEqual(yield* warnings(), [
        { projectId: "p", title: "Shop", kind: "no_remote", count: 0 },
      ]);
      const local = yield* recover("local");
      assert.deepEqual(restoredFolder(local), { origin: "local", folder: "Shop", base });
      assert.isUndefined(yield* Effect.promise(() => checkRepository(local, repo)));
      git("remote", "add", "origin", "https://example.invalid/team/shop.git");
      git("update-ref", "refs/remotes/origin/main", "HEAD~1");
      assert.deepEqual(yield* warnings(), [
        { projectId: "p", title: "Shop", kind: "unpushed", count: 1 },
      ]);
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      assert.deepEqual(yield* warnings(), []);
      git("checkout", "-q", "-b", "feature");
      git("commit", "-q", "--allow-empty", "-m", "Local feature");
      git("checkout", "-q", "main");
      assert.deepEqual(yield* warnings(), [
        { projectId: "p", title: "Shop", kind: "unpushed", count: 1 },
      ]);
      git("remote", "rename", "origin", "upstream");
      assert.deepEqual(yield* warnings(), [
        { projectId: "p", title: "Shop", kind: "unpushed", count: 1 },
      ]);
      git("update-ref", "refs/remotes/upstream/feature", "feature");
      assert.deepEqual(yield* warnings(), []);
      git("remote", "rename", "upstream", "origin");
      const saved = yield* recover("remote");
      git("remote", "set-url", "origin", "git@example.invalid:team/shop.git");
      assert.isUndefined(yield* Effect.promise(() => checkRepository(saved, repo)));
      git("checkout", "-q", "--detach", "HEAD~1");
      assert.include(
        yield* Effect.promise(() => checkRepository(saved, repo)) ?? "",
        "Update this folder first",
      );
      assert.include(yield* Effect.promise(() => checkRepository(saved, repo)) ?? "", base);
      const missing = yield* Effect.promise(() => checkRepository(local, repo));
      assert.include(missing ?? "", "Shop");
      assert.notInclude(missing ?? "", root);
      const override = (previous: string, path = repo) =>
        Effect.promise(() => checkRepository(previous, path, true));
      assert.isUndefined(yield* override(saved));
      assert.isUndefined(yield* override(local));
      git("checkout", "-q", "main");
      git("remote", "set-url", "origin", "https://example.invalid/team/other.git");
      assert.include(
        yield* Effect.promise(() => checkRepository(saved, repo)) ?? "",
        "different repository",
      );
      assert.isUndefined(yield* override(saved));
      const subfolder = NodePath.join(repo, "nested");
      NodeFS.mkdirSync(subfolder);
      assert.include(yield* override(saved, subfolder) ?? "", "top-level");
      assert.include(yield* override(saved, root) ?? "", "top-level");
      assert.isUndefined(yield* override("ordinary", subfolder));
      assert.isUndefined(yield* Effect.promise(() => checkRepository(local, repo)));
    }),
);
