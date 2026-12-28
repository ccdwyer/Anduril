import { disconnectProjects } from "./RepositoryIdentity.ts";
import * as DateTime from "effect/DateTime";
import { detachedReason } from "../../execution/RestoredCandidate.ts";
import type * as NodeSqlite from "node:sqlite";
import { accessTables, BackupError, usesExternalQueue } from "./PortableBackup.ts";

const restoredReason = "Stopped because this factory was restored from a backup";

export function pauseRestoredState(
  db: NodeSqlite.DatabaseSync,
  now: number,
  missingRoot: string,
  newOwner: string,
  config: Record<string, string>,
) {
  const at = DateTime.formatIso(DateTime.makeUnsafe(now));
  db.exec("BEGIN IMMEDIATE");
  try {
    const execute = (sql: string, ...values: (string | number)[]) => db.prepare(sql).run(...values);
    if (usesExternalQueue(db))
      throw new BackupError({
        message:
          "This factory uses a separate job queue. This backup can't be started on another computer yet.",
      });
    for (const table of accessTables) db.exec(`DELETE FROM ${table}`);
    db.exec(`
    DELETE FROM factory_project_memberships;
    DELETE FROM factory_source_identity_links;
    UPDATE factory_preview_cards SET state='blocked',edge_detail='The old computer may have sent this preview. Check the destination before trying again.' WHERE state='submission_ambiguous';
    DELETE FROM factory_project_principals;
    DELETE FROM factory_collab_presence;
    DELETE FROM factory_live_viewing_run_viewers;
    UPDATE factory_live_viewing_project_settings SET enabled=0;
    DELETE FROM factory_mobile_install_links;
    DELETE FROM factory_computer_setup;
    DELETE FROM factory_team_configs;
    DELETE FROM factory_trusted_actions;
    DELETE FROM issue_tracker_bindings;
    DELETE FROM issue_tracker_accounts;
    UPDATE factory_steering_turn_ends SET continuation=NULL,starting_deliveries_json=NULL WHERE continuation IN ('pending','starting');
    UPDATE factory_steering_stop_holds SET state='released' WHERE state='holding';
    UPDATE factory_ideation_sessions SET yolo_enabled=0,yeet_enabled=0;
    UPDATE factory_plugin_project_bindings SET enabled=0,requires_review=1 WHERE plugin_name LIKE 'factory.intake.%';
    DELETE FROM factory_builder_choices;
    DELETE FROM factory_builder_reports;
    DELETE FROM factory_request_affinity;
    DELETE FROM factory_remote_check_routes;
    DELETE FROM factory_fleet_workers;
    DELETE FROM factory_scheduler_slots;
    DELETE FROM factory_scheduler_queue;
    DELETE FROM factory_concurrency_slot_waiters;
    DELETE FROM factory_feature_advance_holds;
    UPDATE factory_intake_outbox SET payload_json=json_set(payload_json,'$.repositoryDigest','system:restore')
      WHERE json_valid(payload_json) AND json_type(payload_json,'$.repositoryDigest')='text'
      AND (status<>'dispatched' OR dispatched_run_id IN (
        SELECT run_id FROM factory_workflow_starter_runs WHERE status IN ('pending','running','failed')
      ));
    DELETE FROM factory_plugin_project_bindings WHERE plugin_name='factory.workspace.repository';
    UPDATE factory_intake_cursors SET enabled=0;
    UPDATE factory_notification_policies SET enabled=0;
    UPDATE factory_notification_events SET state=CASE state WHEN 'sending' THEN 'unknown' ELSE 'superseded' END WHERE state IN ('pending','sending');
    UPDATE factory_attempts SET active=0,turn_open=0;
    UPDATE factory_steering_frozen_effects SET released=1;
    UPDATE factory_steering_holds SET state='released' WHERE state IN ('pending','held','active','frozen');
    UPDATE factory_team_requests SET stop_requested=1;
    UPDATE factory_team_tasks SET status='stopped' WHERE status IN ('pending','launching','running');

    UPDATE factory_feature_runs SET retired=1;
    UPDATE factory_verify_head_runs SET repo_path='',workspace_path='',workspace_removed_at_ms=0;
    UPDATE factory_execution_correlations SET repo_path=NULL,workspace_path=NULL,worktree_root=NULL,
      pending_delivery=NULL,pending_merge_method=NULL,pending_merge_base_sha=NULL,
      local_delivery=CASE WHEN status='merged' AND json_valid(local_delivery) THEN
        CASE WHEN json_extract(local_delivery,'$.undo.completed')=1 THEN json_set(local_delivery,'$.repoPath','') END END,
      yolo_enabled=0,yeet_enabled=0,repair_reason=NULL,repair_head_sha=NULL;
    DELETE FROM task_folders;
    DELETE FROM pending_settle_scripts;
    DELETE FROM provider_session_runtime;
    DELETE FROM provider_auto_update_releases;
    DELETE FROM projection_thread_sessions;
    DELETE FROM orchestration_v2_projection_provider_session_bindings;
    DELETE FROM orchestration_v2_thread_launch_workflows;
    UPDATE projection_threads SET worktree_path=NULL,title_regeneration_request_id=NULL,title_regeneration_started_at=NULL,snoozed_until=NULL;
    UPDATE orchestration_v2_projection_threads SET active_provider_thread_id=NULL,
      payload_json=json_set(payload_json,'$.worktreePath',NULL,'$.activeProviderThreadId',NULL,'$.snoozedUntil',NULL);
    UPDATE orchestration_v2_projection_provider_threads SET status='closed',payload_json=json_set(payload_json,'$.status','closed');
    UPDATE orchestration_v2_projection_provider_sessions SET status='stopped',payload_json=json_set(payload_json,'$.status','stopped');
    UPDATE orchestration_v2_projection_subagents SET completion_delivery_state='disposed',
      payload_json=json_set(payload_json,'$.completionDelivery',json_object('state','disposed','observedByRunId',NULL))
      WHERE completion_delivery_state IN ('pending','claimed');
    UPDATE orchestration_v2_projection_provider_threads SET payload_json=json_remove(payload_json,'$.pendingBackgroundTasks');
    UPDATE scheduled_tasks SET enabled=0,webhook_token=NULL,webhook_secret=NULL,next_run_at=NULL,
      pending_outcome_thread_id=NULL,pending_outcome_message_id=NULL,last_run_queued=0;
    DELETE FROM scheduled_task_webhook_pending;
    DELETE FROM launch_notices;
    DELETE FROM workflow_hooks;
    DELETE FROM workflow_mail;
    DELETE FROM workflow_pool_places;
    DELETE FROM workflow_triggers;
    DELETE FROM workflow_waits;
  `);
    execute(
      "UPDATE factory_distributed_jobs SET state='cancelled',lease_digest=NULL,lease_until_ms=NULL,version=version+1,updated_at_ms=? WHERE state IN ('queued','running')",
      now,
    );
    if (
      db
        .prepare(`SELECT 1 FROM factory_candidate_manifests m JOIN factory_candidate_job_history h
      ON h.rerun_command_id='restore:'||m.candidate_id
      WHERE h.rerun_by IS NOT 'system:restore' OR h.candidate_id IS NOT m.candidate_id LIMIT 1`)
        .get()
    )
      throw new BackupError({
        message:
          "Recovery found a conflicting build history marker. The backup is unchanged. Report this conflict to Anduril support before trying again.",
      });
    // The manifest is immutable. Archive its verification once, so even a restarted
    // correlation cannot make this candidate's old absolute path live again.
    execute(
      `INSERT INTO factory_candidate_job_history
    (candidate_id,intent_revision,status,claimed_at_ms,detail,rerun_command_id,rerun_by,rerun_at_ms)
    SELECT m.candidate_id,j.intent_revision,COALESCE(j.status,'blocked'),j.claimed_at_ms,j.detail,
      'restore:'||m.candidate_id,'system:restore',? FROM factory_candidate_manifests m LEFT JOIN factory_candidate_jobs j USING(candidate_id)
    WHERE NOT EXISTS (SELECT 1 FROM factory_candidate_job_history h WHERE h.rerun_command_id='restore:'||m.candidate_id )`,
      now,
    );
    execute(
      "UPDATE factory_project_checks SET status='error',log=? WHERE status IN ('pending','running')",
      restoredReason,
    );
    execute("UPDATE factory_queue_authority SET owner=? WHERE id=1", newOwner);
    disconnectProjects(db, missingRoot, config);
    execute(
      "UPDATE factory_builds_switches SET enabled=0,updated_by='system:restore',updated_at_ms=?",
      now,
    );
    execute(
      "INSERT OR IGNORE INTO factory_builds_switches SELECT 'project:'||project_id,0,'system:restore',? FROM projection_projects",
      now,
    );
    execute("UPDATE factory_fleet_leases SET active=0,revoked_at_ms=? WHERE active=1", now);
    execute(
      "UPDATE factory_concurrency_requests SET state='released',released_at_ms=?,updated_at_ms=?,waiting_reason=NULL,wait_id=NULL,waiting_for_json=NULL,wait_run_id=NULL,wait_step_id=NULL,wait_unblocker=NULL,wait_opened_at_ms=NULL WHERE state!='released'",
      now,
      now,
    );
    execute(
      "UPDATE factory_workflow_slot_transfers SET state='released',released_at_ms=? WHERE state!='released'",
      now,
    );
    execute(
      "UPDATE factory_steering_commands SET delivery_state='withdrawn',reroute_owed=0,withdrawn_at=?,withdrawn_by='system:restore' WHERE delivery_state NOT IN ('applied','verified','withdrawn','undeliverable')",
      at,
    );
    execute(
      "UPDATE factory_steering_effects SET state='ambiguous',finished_at=?,idempotent_retry='rejected' WHERE state IN ('claimed','ambiguous')",
      at,
    );
    execute(
      "UPDATE factory_steering_revision_followups SET state='failed',failed_at=?,failure='unanswered' WHERE state NOT IN ('delivered','failed')",
      at,
    );
    execute(
      "UPDATE factory_steering_control_changes SET lift_completed_at=? WHERE lift_completed_at IS NULL AND mode='open'",
      at,
    );
    execute(
      "UPDATE factory_steering_stops SET state='failed',finished_at=?,failed_at=? WHERE finished_at IS NULL",
      at,
      at,
    );
    execute(
      "UPDATE factory_intake_outbox SET status='failed',last_error=?,updated_at_ms=? WHERE status IN ('pending','claimed')",
      restoredReason,
      now,
    );
    execute(
      "UPDATE factory_dispatch_outbox SET status='interrupted',error_message=?,updated_at_ms=? WHERE status IN ('reserved','dispatched')",
      restoredReason,
      now,
    );
    execute(
      "UPDATE factory_approval_wakeups SET status='cancelled',last_error=?,completed_at_ms=? WHERE status IN ('pending','claimed','failed')",
      restoredReason,
      now,
    );
    execute(
      "UPDATE factory_candidate_jobs SET status='failed',detail=? WHERE status IN ('pending','running')",
      restoredReason,
    );
    execute(
      "UPDATE factory_candidate_jobs SET status='blocked',detail=? WHERE status IN ('verified','project_checks_passed','blocked')",
      detachedReason,
    );
    execute(
      "UPDATE factory_feature_children SET status='failed',last_error=? WHERE status IN ('planned','dispatched','superseding')",
      restoredReason,
    );
    execute(
      "UPDATE factory_revert_operations SET status='failed',error_message=?,completed_at_ms=? WHERE status IN ('planned','checking','pr_opened','merged')",
      restoredReason,
      now,
    );
    execute(
      `UPDATE factory_execution_correlations SET status='cancelled',updated_at_ms=?
       WHERE status NOT IN ('completed','merged','cancelled','failed','superseded','budget_exceeded','timed_out')
         AND NOT (status='waiting_approval' AND EXISTS (
           SELECT 1 FROM factory_interpreter_runs r JOIN factory_steering_decisions d ON d.decision_id=r.pending_decision_id
           WHERE r.run_id=factory_execution_correlations.interpreted_run_id AND r.status='waiting_approval' AND d.state='open'
         ) AND NOT EXISTS (
           SELECT 1 FROM factory_steering_effects e WHERE e.request_id=factory_execution_correlations.request_id AND e.state='ambiguous'
         ))`,
      now,
    );
    execute(
      "UPDATE factory_interpreter_runs SET status='cancelled',failure_reason=?,updated_at_ms=? WHERE status='running' OR (status='waiting_approval' AND NOT EXISTS (SELECT 1 FROM factory_execution_correlations c WHERE c.interpreted_run_id=factory_interpreter_runs.run_id AND c.status='waiting_approval'))",
      restoredReason,
      now,
    );
    // The old card is evidence. A restart must get a new run, verification and decision.
    execute(
      `UPDATE factory_workflow_starter_runs SET status='failed',error_message=?,ended_at_ms=?
      WHERE status IN ('pending','running') AND run_id IN (
        SELECT outer_run_id FROM factory_execution_correlations WHERE status='waiting_approval'
      )`,
      detachedReason,
      now,
    );
    execute(
      "UPDATE factory_interpreter_runs SET status='failed',failure_reason=?,updated_at_ms=? WHERE status='waiting_approval'",
      detachedReason,
      now,
    );
    execute(
      "UPDATE factory_execution_correlations SET status='failed',updated_at_ms=? WHERE status='waiting_approval'",
      now,
    );
    for (const table of [
      "factory_workflow_calls",
      "factory_workflow_detached_tasks",
      "factory_workflow_starter_runs",
    ]) {
      execute(
        `UPDATE ${table} SET status='failed',error_message=?,ended_at_ms=? WHERE status IN ('pending','running')`,
        restoredReason,
        now,
      );
    }
    execute(
      "UPDATE orchestration_v2_effect_outbox SET status='cancelled',last_error=?,completed_at=?,lease_owner=NULL,lease_expires_at=NULL WHERE status IN ('pending','running')",
      restoredReason,
      at,
    );
    for (const table of [
      "runs",
      "run_attempts",
      "provider_turns",
      "nodes",
      "turn_items",
      "subagents",
      "runtime_requests",
    ]) {
      execute(
        `UPDATE orchestration_v2_projection_${table} SET status='cancelled',payload_json=json_set(payload_json,'$.status','cancelled') WHERE status IN ('pending','preparing','queued','starting','running','waiting')`,
      );
    }
    execute(
      "UPDATE workflow_steps SET status='failed',detail=?,ended_at=? WHERE ended_at IS NULL",
      restoredReason,
      at,
    );
    execute(
      "UPDATE workflow_runs SET status='cancelled',detail=?,ended_at=?,engine_pruned_at=?,held=0 WHERE ended_at IS NULL",
      restoredReason,
      at,
      at,
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
