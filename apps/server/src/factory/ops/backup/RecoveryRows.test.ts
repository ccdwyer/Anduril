import * as NodeSqlite from "node:sqlite";
import {
  FactoryKnownExecutionStatus,
  FactoryKnownCandidateVerificationStatus,
} from "@t3tools/contracts/factoryExecution";
import { SteeringDeliveryState, SteeringEffectState } from "@t3tools/contracts/factorySteering";
import { assert, it } from "@effect/vitest";
import { pauseRestoredState } from "./RecoveryState.ts";
import { accessTables } from "./PortableBackup.ts";
import { fixture } from "./RecoveryFixture.ts";
import * as Effect from "effect/Effect";

type Row = Record<string, string | number | null>;
const removed = [
  ...accessTables,
  "factory_builder_choices",
  "factory_builder_reports",
  "factory_collab_presence",
  "factory_computer_setup",
  "factory_concurrency_slot_waiters",
  "factory_feature_advance_holds",
  "factory_fleet_workers",
  "factory_live_viewing_run_viewers",
  "factory_mobile_install_links",
  "factory_project_memberships",
  "factory_project_principals",
  "factory_remote_check_routes",
  "factory_request_affinity",
  "factory_scheduler_queue",
  "factory_scheduler_slots",
  "factory_source_identity_links",
  "factory_team_configs",
  "factory_trusted_actions",
  "issue_tracker_accounts",
  "issue_tracker_bindings",
  "orchestration_v2_projection_provider_session_bindings",
  "orchestration_v2_thread_launch_workflows",
  "pending_settle_scripts",
  "projection_thread_sessions",
  "provider_auto_update_releases",
  "provider_session_runtime",
  "scheduled_task_webhook_pending",
  "launch_notices",
  "task_folders",
  "workflow_hooks",
  "workflow_mail",
  "workflow_pool_places",
  "workflow_triggers",
  "workflow_waits",
];
const workflow = "pending running completed failed cancelled timed_out";
const states: Record<string, string> = {
  factory_fleet_workers: "active draining revoked offline",
  factory_approval_wakeups: "pending claimed completed failed cancelled",
  factory_candidate_jobs: FactoryKnownCandidateVerificationStatus.literals.join(" "),
  factory_candidate_job_history: FactoryKnownCandidateVerificationStatus.literals.join(" "),
  factory_concurrency_requests: "waiting admitted released",
  factory_dispatch_outbox:
    "reserved dispatched completed failed interrupted timed_out budget_halted",
  factory_distributed_jobs: "queued running passed failed cancelled indeterminate",
  factory_execution_correlations: FactoryKnownExecutionStatus.literals.join(" "),
  factory_feature_children: "planned dispatched failed superseding superseded",
  factory_ideation_sessions: "discuss feasibility plan draft spec_review revise ready_for_build",
  factory_intake_outbox: "pending claimed dispatched failed",
  factory_interpreter_runs: "running waiting_approval completed failed budget_exceeded cancelled",
  factory_notification_events: "pending sending sent unknown superseded failed",
  factory_preview_cards: "ready needs_fresh_binary link_expired submission_ambiguous blocked",
  factory_project_checks: "pending running passed failed error",
  factory_revert_operations:
    "planned checking pr_opened merged verified_restored conflict_parked failed",
  factory_steering_commands: SteeringDeliveryState.literals.join(" "),
  factory_steering_control_changes: "open held",
  factory_steering_effects: SteeringEffectState.literals.join(" "),
  factory_steering_holds: "pending held active frozen released withdrawn",
  factory_steering_revision_followups: "pending sent delivered failed",
  factory_steering_stops: "pending failed completed",
  factory_steering_stop_holds: "holding released",
  factory_steering_turn_ends: "pending starting started",
  factory_team_tasks: "pending launching running completed failed stopped not-started unknown",
  factory_workflow_calls: workflow,
  factory_workflow_detached_tasks: workflow,
  factory_workflow_starter_runs: workflow,
  factory_workflow_slot_transfers: "active transferred released",
  orchestration_v2_effect_outbox: "pending running succeeded failed cancelled",
  orchestration_v2_projection_provider_sessions: "starting running idle stopped",
  orchestration_v2_projection_provider_threads: "active idle closed",
  workflow_steps: workflow,
  workflow_runs: workflow,
};
for (const table of [
  "runs",
  "run_attempts",
  "provider_turns",
  "nodes",
  "turn_items",
  "subagents",
  "runtime_requests",
])
  states["orchestration_v2_projection_" + table] =
    "pending preparing queued starting running waiting completed failed cancelled";

function decision(table: string, state: string, n: number): [Row, Row] {
  const terminal = ["completed", "failed", "cancelled", "timed_out"].includes(state);
  const status = (active: string, end: string): [Row, Row] => [
    { status: state },
    { status: active.split(" ").includes(state) ? end : state },
  ];
  if (
    table.startsWith("orchestration_v2_projection_") &&
    table in states &&
    !table.endsWith("provider_sessions") &&
    !table.endsWith("provider_threads")
  ) {
    const [before, after] = status(
      "pending preparing queued starting running waiting",
      "cancelled",
    );
    if (table.endsWith("subagents")) {
      before.completion_delivery_state = n === 1 ? "pending" : "claimed";
      after.completion_delivery_state = "disposed";
    }
    return [before, after];
  }
  switch (table) {
    case "factory_approval_wakeups":
      return status("pending claimed failed", "cancelled");
    case "factory_candidate_jobs":
      return ["verified", "project_checks_passed"].includes(state)
        ? [{ status: state }, { status: "blocked" }]
        : status("pending running", "failed");
    case "factory_candidate_job_history":
      return [{ status: state }, { status: state }];
    case "factory_concurrency_requests":
      return [
        {
          state,
          ...(state === "waiting"
            ? { waiting_reason: "busy", wait_id: "wait" }
            : state === "admitted"
              ? { admitted_at_ms: 1 }
              : { released_at_ms: 1 }),
        },
        { state: "released", waiting_reason: null, wait_id: null },
      ];
    case "factory_dispatch_outbox":
      return status("reserved dispatched", "interrupted");
    case "factory_distributed_jobs":
      return [
        {
          state,
          ...(state === "running"
            ? { lease_digest: "lease", worker_id: "worker", lease_until_ms: 1 }
            : ["passed", "failed"].includes(state)
              ? { ok: Number(state === "passed"), output_sha256: "result" }
              : {}),
        },
        { state: n <= 2 ? "cancelled" : state, ...(n <= 2 ? { updated_at_ms: 100 } : {}) },
      ];
    case "factory_execution_correlations":
      return status(
        "pending admitted running waiting_approval remote_unknown_parked pr_opened pr_changes_requested pr_ci_failed pr_pending_review pr_pending_checks pr_conflict pr_closed pr_blocked",
        "cancelled",
      );
    case "factory_feature_children":
      return status("planned dispatched superseding", "failed");
    case "factory_ideation_sessions":
      return [
        { stage: state, yolo_enabled: 1, yeet_enabled: 1 },
        { stage: state, yolo_enabled: 0, yeet_enabled: 0 },
      ];
    case "factory_intake_outbox":
      return status("pending claimed", "failed");
    case "factory_interpreter_runs":
      return status("running waiting_approval", "cancelled");
    case "factory_notification_events":
      return [
        { state, policy_seq: 1 },
        { state: state === "pending" ? "superseded" : state === "sending" ? "unknown" : state },
      ];
    case "factory_preview_cards":
      return [{ state }, { state: state === "submission_ambiguous" ? "blocked" : state }];
    case "factory_project_checks":
      return status("pending running", "error");
    case "factory_revert_operations":
      return status("planned checking pr_opened merged", "failed");
    case "factory_steering_commands":
      return [
        { delivery_state: state },
        {
          delivery_state: ["applied", "verified", "withdrawn", "undeliverable"].includes(state)
            ? state
            : "withdrawn",
        },
      ];
    case "factory_steering_control_changes":
      return [
        { mode: state },
        { lift_completed_at: state === "open" ? "1970-01-01T00:00:00.100Z" : null },
      ];
    case "factory_steering_effects":
      return [{ state }, { state: state === "claimed" ? "ambiguous" : state }];
    case "factory_steering_holds":
      return [{ state }, { state: state === "withdrawn" ? state : "released" }];
    case "factory_steering_stop_holds":
    case "factory_workflow_slot_transfers":
      return [{ state }, { state: "released" }];
    case "factory_steering_revision_followups":
      return [{ state }, { state: state === "delivered" ? state : "failed" }];
    case "factory_steering_stops":
      return [
        { state, finished_at: state === "pending" ? null : "then" },
        { state: state === "pending" ? "failed" : state },
      ];
    case "factory_steering_turn_ends":
      return [{ continuation: state }, { continuation: state === "started" ? state : null }];
    case "factory_team_tasks":
      return [
        { status: state, parent: 1, checkout: "{}", receipt: "{}" },
        status("pending launching running", "stopped")[1],
      ];
    case "factory_workflow_calls":
    case "factory_workflow_detached_tasks":
    case "factory_workflow_starter_runs":
      return status("pending running", "failed");
    case "orchestration_v2_effect_outbox":
      return status("pending running", "cancelled");
    case "orchestration_v2_projection_provider_sessions":
      return [{ status: state }, { status: "stopped" }];
    case "orchestration_v2_projection_provider_threads":
      return [{ status: state }, { status: "closed" }];
    case "workflow_steps":
    case "workflow_runs":
      return [
        { status: state, ended_at: terminal ? "then" : null },
        { status: terminal ? state : table === "workflow_steps" ? "failed" : "cancelled" },
      ];
    default:
      return [{ status: state }, {}];
  }
}
const flags: Record<string, [Row, Row]> = {
  factory_attempts: [
    { active: 1, turn_open: 1 },
    { active: 0, turn_open: 0 },
  ],
  factory_builds_switches: [{ scope: "server", enabled: 1 }, { enabled: 0 }],
  factory_feature_runs: [{ retired: 0 }, { retired: 1 }],
  factory_fleet_leases: [{ active: 1 }, { active: 0 }],
  factory_intake_cursors: [{ enabled: 1 }, { enabled: 0 }],
  factory_live_viewing_project_settings: [{ enabled: 1 }, { enabled: 0 }],
  factory_notification_policies: [{ enabled: 1 }, { enabled: 0 }],
  factory_plugin_project_bindings: [
    { plugin_name: "factory.intake.test", enabled: 1 },
    { enabled: 0, requires_review: 1 },
  ],
  factory_steering_frozen_effects: [{ released: 0 }, { released: 1 }],
  factory_team_requests: [{ stop_requested: 0 }, { stop_requested: 1 }],
  factory_verify_head_runs: [
    { workspace_path: "old" },
    { workspace_path: "", workspace_removed_at_ms: 0 },
  ],
  orchestration_v2_projection_threads: [
    { active_provider_thread_id: "old" },
    { active_provider_thread_id: null },
  ],
  projection_projects: [{ auto_pull: 1 }, { auto_pull: 0 }],
  projection_threads: [{ worktree_path: "old" }, { worktree_path: null }],
  scheduled_tasks: [{ enabled: 1 }, { enabled: 0 }],
};
function seed(db: NodeSqlite.DatabaseSync, table: string, n: number, values: Row) {
  const columns = db.prepare("SELECT * FROM pragma_table_info(?)").all(table);
  const row: Row = {};
  for (const col of columns) {
    const name = String(col.name);
    if (!col.pk && (!col.notnull || col.dflt_value !== null)) continue;
    row[name] = /INT|REAL/.test(String(col.type))
      ? n
      : name.endsWith("_json")
        ? "{}"
        : name.endsWith("sha256")
          ? String(n).padStart(64, "0")
          : "row" + n;
  }
  const special: Row = {
    pool_kind: "interactive",
    provider_family: "claude",
    required_pool: "interactive",
    os: "linux",
    isolation_mode: "one_worker_per_project",
    network_path: "local",
    role: "pm",
    artifact_kind: "web_preview",
    source_merge_method: "merge",
    slot_handoff: "none",
    handoff_mode: "release_before_call",
    cancellation_policy: "independent",
    ref_kind: "commit",
    requested_via: "rpc",
    script: "test",
    template_pins_json: "[]",
    node_ids_json: "[]",
    completed_node_ids_json: "[]",
    capabilities_json: "[]",
    secret_names_json: "[]",
    labels_json: "{}",
    ticket_digest: String(n).padStart(64, "0"),
    required_capabilities_json: "[]",
    expires_at_ms: n + 1,
    target_url: "https://example.invalid",
    depends_on_json: "[]",
    platforms_json: "[]",
    checkouts: "[]",
  };
  for (const key of Object.keys(row)) if (special[key] !== undefined) row[key] = special[key];
  if (table === "factory_feature_children") row.run_id = "run" + n;
  if (table === "factory_source_identity_links") row.provider = "github";
  if (table === "factory_fleet_worker_credentials") row.kind = "enrollment";
  Object.assign(row, values);
  const names = Object.keys(row);
  db.prepare(
    "INSERT INTO " +
      table +
      " (" +
      names.map((key) => '"' + key + '"').join(",") +
      ") VALUES (" +
      names.map(() => "?").join(",") +
      ")",
  ).run(...Object.values(row));
  const keys = columns.filter((col) => col.pk).map((col) => String(col.name));
  if (!keys.length) return () => db.prepare("SELECT * FROM " + table).get();
  return () =>
    db
      .prepare(
        "SELECT * FROM " +
          table +
          " WHERE " +
          keys.map((key) => '"' + key + '" IS ?').join(" AND "),
      )
      .get(...keys.map((key) => row[key]!));
}

it.effect("converts every state of every table the recovery transaction writes", () =>
  Effect.gen(function* () {
    const { db } = yield* fixture;
    const checks: Array<() => void> = [];
    const seeded = new Set<string>();

    const add = (table: string, n: number, values: Row, expected: Row) => {
      const read = seed(db, table, n, values);
      seeded.add(table);
      checks.push(() => {
        if (removed.includes(table)) assert.isUndefined(read(), table);
        else assert.deepInclude({ ...read() }, expected, table + " " + JSON.stringify(values));
      });
    };
    add(
      "factory_mobile_artifacts",
      1,
      { status: "building", platform: "ios", revision: "a".repeat(40) },
      {},
    );
    add(
      "factory_mobile_deliveries",
      1,
      { route: "build", platform: "ios", revision: "a".repeat(40) },
      {},
    );
    add("factory_org_credential_versions", 1, { status: "active" }, {});
    add("factory_plugins", 1, { name: "factory.intake.test", kind: "intake" }, {});
    for (const [table, [before, after]] of Object.entries(flags)) add(table, 1, before, after);
    for (const [table, list] of Object.entries(states))
      list.split(" ").forEach((state, i) => add(table, i + 1, ...decision(table, state, i + 1)));
    for (const table of removed) if (!(table in states)) add(table, 1, {}, {});

    // Check state lists against the real constraints, including future additions.
    for (const table of seeded) {
      if (!(table in states) && !(table in flags) && !removed.includes(table)) continue;
      const schema = String(
        db.prepare("SELECT sql FROM sqlite_master WHERE name=?").get(table)?.sql,
      );
      for (const match of schema.matchAll(/\b(state|status|stage)\s+IN\s*\(([^)]+)\)/gi)) {
        for (const value of match[2]!.matchAll(/'([^']+)'/g))
          assert.isDefined(
            db.prepare(`SELECT 1 FROM ${table} WHERE ${match[1]}=?`).get(value[1]!),
            table + " " + value[1],
          );
      }
    }
    assert.isDefined(db.prepare("SELECT * FROM factory_queue_authority").get());
    seeded.add("factory_queue_authority");
    const written = new Set<string>();
    const { SQLITE_INSERT, SQLITE_UPDATE, SQLITE_DELETE, SQLITE_OK } = NodeSqlite.constants;
    const writes = new Set<number>([SQLITE_INSERT, SQLITE_UPDATE, SQLITE_DELETE]);
    db.setAuthorizer((op, table, _column, _db, trigger) => {
      if (!trigger && table && writes.has(op)) written.add(table);
      return SQLITE_OK;
    });
    try {
      pauseRestoredState(db, 100, "unconnected/", "new-owner", {});
    } finally {
      db.setAuthorizer(null);
    }
    assert.deepEqual(
      [...written].filter((t) => !seeded.has(t)),
      [],
    );
    assert.equal(db.prepare("SELECT owner FROM factory_queue_authority").get()?.owner, "new-owner");
    for (const check of checks) check();
  }),
);
