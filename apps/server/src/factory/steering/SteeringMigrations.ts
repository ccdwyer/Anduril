import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

// Own tracking table: the upstream migrator runs only ids above the highest recorded one, so
// factory ids in its list (or interleaved with the coordinator's) would be skipped.
const MIGRATIONS_TABLE = "factory_steering_sql_migrations";

const migration0001 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Coordinator ids (request, step, attempt) are plain TEXT: no FKs across migrators.
  yield* sql`
    CREATE TABLE factory_steering_commands (
      receipt_order INTEGER PRIMARY KEY AUTOINCREMENT,
      command_id TEXT NOT NULL UNIQUE,
      payload_json TEXT NOT NULL,
      request_id TEXT NOT NULL,
      author TEXT NOT NULL,
      kind TEXT NOT NULL,
      step_id TEXT NOT NULL,
      seen_attempt_id TEXT NOT NULL,
      expected_intent_revision INTEGER NOT NULL,
      received_at TEXT NOT NULL,
      delivery_state TEXT NOT NULL,
      target_attempt_id TEXT,
      retargeted_from_attempt_id TEXT,
      current_intent_revision INTEGER,
      undeliverable_reason TEXT
    )
  `;
  yield* sql`
    CREATE INDEX factory_steering_commands_request
    ON factory_steering_commands (request_id, receipt_order)
  `;
  yield* sql`
    CREATE TABLE factory_steering_holds (
      hold_id TEXT PRIMARY KEY NOT NULL,
      command_id TEXT NOT NULL REFERENCES factory_steering_commands(command_id),
      request_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      state TEXT NOT NULL,
      classification TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (command_id, step_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX factory_steering_holds_active
    ON factory_steering_holds (request_id, step_id) WHERE state = 'held'
  `;
});

const migration0002 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Per-request source sequence for the `coordinator:steering:<requestId>` emitter.
  yield* sql`
    CREATE TABLE factory_steering_emitters (
      request_id TEXT PRIMARY KEY NOT NULL,
      last_source_seq INTEGER NOT NULL
    ) WITHOUT ROWID
  `;
  // Which command moved the revision, and what it affects; the counter is the coordinator's.
  yield* sql`
    CREATE TABLE factory_steering_revisions (
      request_id TEXT NOT NULL,
      intent_revision INTEGER NOT NULL,
      command_id TEXT NOT NULL UNIQUE REFERENCES factory_steering_commands(command_id),
      affected_step_ids_json TEXT NOT NULL,
      constraints_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (request_id, intent_revision)
    ) WITHOUT ROWID
  `;
  yield* sql`ALTER TABLE factory_steering_holds ADD COLUMN classified_at TEXT`;
  // Every verdict, including re-classifications. A verdict is valid only for the intent revision
  // it was evaluated against; storing it lets material commands apply in receipt order.
  yield* sql`
    CREATE TABLE factory_steering_classifications (
      command_id TEXT NOT NULL REFERENCES factory_steering_commands(command_id),
      attempt INTEGER NOT NULL,
      evaluated_revision INTEGER NOT NULL,
      classification TEXT NOT NULL,
      cause TEXT NOT NULL,
      confidence REAL NOT NULL,
      affected_step_ids_json TEXT NOT NULL,
      constraints_json TEXT NOT NULL,
      model TEXT,
      prompt_template TEXT,
      classified_at TEXT NOT NULL,
      PRIMARY KEY (command_id, attempt)
    ) WITHOUT ROWID
  `;
});

const migration0003 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Highest escalation reached by a held hold: null, 'author' or 'owner'. Never releases.
  yield* sql`ALTER TABLE factory_steering_holds ADD COLUMN escalation_level TEXT`;
  yield* sql`ALTER TABLE factory_steering_commands ADD COLUMN confirmed_by TEXT`;
  yield* sql`ALTER TABLE factory_steering_commands ADD COLUMN confirmed_at TEXT`;
  yield* sql`ALTER TABLE factory_steering_commands ADD COLUMN withdrawn_by TEXT`;
  yield* sql`ALTER TABLE factory_steering_commands ADD COLUMN withdrawn_at TEXT`;
});

const migration0004 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A decision card and, once decided, its plan 3.7 record. Validity is derived, never stored.
  yield* sql`
    CREATE TABLE factory_steering_decisions (
      decision_id TEXT PRIMARY KEY NOT NULL,
      card_json TEXT NOT NULL,
      state TEXT NOT NULL,
      opened_at TEXT NOT NULL,
      action TEXT,
      command_id TEXT UNIQUE,
      decide_json TEXT,
      decided_at TEXT,
      superseded_by TEXT
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE factory_steering_stops (
      command_id TEXT PRIMARY KEY NOT NULL,
      payload_json TEXT NOT NULL,
      request_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      -- The turn open at receipt; null when none was. A retry never interrupts a later turn.
      turn_epoch INTEGER,
      state TEXT NOT NULL,
      received_at TEXT NOT NULL,
      finished_at TEXT
    ) WITHOUT ROWID
  `;
});

const migration0005 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // B1-8: the prompt template versions each run used. One version per template per run.
  yield* sql`
    CREATE TABLE factory_steering_template_uses (
      run_id TEXT NOT NULL,
      template_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      PRIMARY KEY (run_id, template_id)
    ) WITHOUT ROWID
  `;
});

const migration0006 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // B1-13 delivery track. Delivery is a recorded fact even when a later verdict moves the state.
  // Each claim is a numbered hand-off; results and acknowledgments must name the current one.
  yield* sql`ALTER TABLE factory_steering_commands ADD COLUMN delivery_seq INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE factory_steering_commands ADD COLUMN delivery_id TEXT`;
  yield* sql`ALTER TABLE factory_steering_commands ADD COLUMN routed_at TEXT`;
  yield* sql`ALTER TABLE factory_steering_commands ADD COLUMN delivered_at TEXT`;
  yield* sql`ALTER TABLE factory_steering_commands ADD COLUMN delivery_level TEXT`;
  yield* sql`ALTER TABLE factory_steering_commands ADD COLUMN wait_id TEXT`;
  yield* sql`ALTER TABLE factory_steering_commands ADD COLUMN wait_deadline_ms INTEGER`;
  yield* sql`ALTER TABLE factory_steering_commands ADD COLUMN blocked_reason TEXT`;
});

const migration0007 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // B1-15: one row per logical effect key; the primary key is the at-most-one-claim guarantee.
  yield* sql`
    CREATE TABLE factory_steering_effects (
      effect_key TEXT PRIMARY KEY NOT NULL,
      effect_type TEXT NOT NULL,
      request_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      intent_revision INTEGER NOT NULL,
      fence_json TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      state TEXT NOT NULL,
      claim INTEGER NOT NULL,
      claimed_at TEXT NOT NULL,
      -- Set when a send starts; a claimed row with it set and no result was interrupted.
      send_started_at TEXT,
      finished_at TEXT,
      remote_ref TEXT,
      outcome TEXT,
      settled_by TEXT,
      -- A resend on idempotency alone: 'pending', or 'rejected' once the remote refused it.
      idempotent_retry TEXT
    ) WITHOUT ROWID
  `;
});

const migration0008 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Fable Q3: a Blocked tool wait reports the tool's class and how long the steer waited.
  yield* sql`ALTER TABLE factory_steering_commands ADD COLUMN wait_class TEXT`;
  yield* sql`ALTER TABLE factory_steering_commands ADD COLUMN wait_started_ms INTEGER`;
});

const migration0009 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // B1-17. A material command is decided only once its bound revision has reached the agent.
  yield* sql`ALTER TABLE factory_steering_commands ADD COLUMN revision_delivered INTEGER`;
  yield* sql`ALTER TABLE factory_steering_commands ADD COLUMN revision_delivered_ms INTEGER`;
  // One verdict per hand-off, decided once by the first non-read-only action (Fable Q4).
  yield* sql`
    CREATE TABLE factory_steering_applications (
      command_id TEXT NOT NULL REFERENCES factory_steering_commands(command_id),
      delivery_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      state TEXT NOT NULL,
      verdict TEXT,
      cause TEXT,
      deciding_action_id TEXT,
      intent_revision INTEGER,
      read_only_skipped INTEGER NOT NULL DEFAULT 0,
      speculative_actions INTEGER NOT NULL DEFAULT 0,
      opened_at TEXT NOT NULL,
      decided_at TEXT,
      PRIMARY KEY (command_id, delivery_id)
    ) WITHOUT ROWID
  `;
  // Each action counts once per hand-off, however often it is observed.
  yield* sql`
    CREATE TABLE factory_steering_application_actions (
      command_id TEXT NOT NULL,
      delivery_id TEXT NOT NULL,
      action_id TEXT NOT NULL,
      PRIMARY KEY (command_id, delivery_id, action_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE factory_steering_verifications (
      command_id TEXT NOT NULL REFERENCES factory_steering_commands(command_id),
      delivery_id TEXT NOT NULL,
      check_ref TEXT NOT NULL,
      passed INTEGER NOT NULL,
      recorded_at TEXT NOT NULL,
      PRIMARY KEY (command_id, delivery_id, check_ref)
    ) WITHOUT ROWID
  `;
});

const migration0010 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // B1-14. The open turn a hand-off was bound to; NULL for the attempt's next turn.
  yield* sql`ALTER TABLE factory_steering_commands ADD COLUMN delivery_turn_epoch INTEGER`;
  // The ended turn whose continuation carries this hand-off.
  yield* sql`ALTER TABLE factory_steering_commands ADD COLUMN continued_from_epoch INTEGER`;
  // A turn the coordinator confirmed ended. A hand-off is never bound to it afterwards, and its
  // unread hand-offs move to one continuation turn.
  yield* sql`
    CREATE TABLE factory_steering_turn_ends (
      attempt_id TEXT NOT NULL,
      turn_epoch INTEGER NOT NULL,
      ended_at TEXT NOT NULL,
      -- NULL when nothing was continued; then 'pending', 'starting' once authorized, 'started'.
      continuation TEXT,
      PRIMARY KEY (attempt_id, turn_epoch)
    ) WITHOUT ROWID
  `;
  // An acknowledgment for a hand-off that was already replaced: kept, and it changes nothing.
  yield* sql`
    CREATE TABLE factory_steering_late_receipts (
      command_id TEXT NOT NULL REFERENCES factory_steering_commands(command_id),
      delivery_id TEXT NOT NULL,
      level TEXT NOT NULL,
      received_at TEXT NOT NULL,
      PRIMARY KEY (command_id, delivery_id)
    ) WITHOUT ROWID
  `;
});

const migration0011 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // B1-18: the rollback control's history; the latest row is the current mode, none means open.
  yield* sql`
    CREATE TABLE factory_steering_control_changes (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      mode TEXT NOT NULL,
      previous_mode TEXT NOT NULL,
      set_by TEXT NOT NULL,
      role TEXT NOT NULL,
      set_at TEXT NOT NULL,
      reason TEXT NOT NULL
    )
  `;
});

const migration0012 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // B1-18 (Fable Q5 (c)): the last control mode each request was told, so a lift reaches
  // requests whose attempt ended under freeze.
  yield* sql`
    CREATE TABLE factory_steering_control_seen (
      request_id TEXT PRIMARY KEY NOT NULL,
      mode TEXT NOT NULL
    ) WITHOUT ROWID
  `;
  // Set while a releasing verdict waits for the freeze to lift; the hold says why it is held.
  yield* sql`ALTER TABLE factory_steering_holds ADD COLUMN frozen_at TEXT`;
  // An effect request refused under freeze, kept to be checked and claimed again on lift.
  // `released` = 1 once a lift claimed it; the row goes when that claim is dispatched.
  yield* sql`
    CREATE TABLE factory_steering_frozen_effects (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      released INTEGER NOT NULL DEFAULT 0,
      effect_key TEXT NOT NULL UNIQUE,
      effect_type TEXT NOT NULL,
      request_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      fence_json TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      refused_at TEXT NOT NULL
    )
  `;
});

const migration0013 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Fable's identity ruling, condition 4: who made each committed transition, as principal and
  // session. One row per transition, so a second confirmation keeps its own.
  yield* sql`
    CREATE TABLE factory_steering_actors (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      command_id TEXT NOT NULL,
      action TEXT NOT NULL,
      principal TEXT NOT NULL,
      session_subject TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    )
  `;
});

const migration0014 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Fable, 2026-12-06 15:29 UTC: an answer to the agent's own question in an active factory
  // request is not held, but the factory record keeps who answered, when and in which request.
  // Written before dispatch; the command's upstream receipt says whether it was accepted.
  yield* sql`
    CREATE TABLE factory_steering_answers (
      command_id TEXT PRIMARY KEY NOT NULL,
      request_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      runtime_request_id TEXT NOT NULL,
      principal TEXT,
      session_id TEXT NOT NULL,
      session_subject TEXT NOT NULL,
      submitted_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;
});

const migration0015 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Fable, 2026-12-06 15:29 UTC: every agent send into a factory request, allowed or refused.
  // Written before dispatch, keyed by command; the upstream receipt says whether it landed.
  yield* sql`
    CREATE TABLE factory_steering_agent_sends (
      command_id TEXT PRIMARY KEY NOT NULL,
      command_type TEXT NOT NULL,
      request_id TEXT NOT NULL,
      target_thread_id TEXT NOT NULL,
      target_step_id TEXT,
      message_id TEXT,
      sender_thread_id TEXT,
      outcome TEXT NOT NULL,
      refusal TEXT,
      -- A queue change: who wrote the queued item (an agent's thread, else upstream's createdBy).
      item_author TEXT,
      -- An answer: 'approval' or 'question'.
      answer_kind TEXT,
      sender_intent_revision INTEGER,
      current_intent_revision INTEGER NOT NULL,
      stale INTEGER NOT NULL,
      recorded_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX factory_steering_agent_sends_message
    ON factory_steering_agent_sends (message_id) WHERE message_id IS NOT NULL
  `;
});

const migration0016 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Fable, 2026-12-06 15:52 UTC: a person's stock Send that committed while another run of its
  // request was active, which the stock-Send gate cannot see.
  yield* sql`
    CREATE TABLE factory_steering_unheld_sends (
      message_id TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      -- Upstream's event sequence of the commit, and its time.
      sequence INTEGER NOT NULL,
      committed_at TEXT NOT NULL,
      active_run_id TEXT NOT NULL,
      detected_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;
  // The last upstream event sequence the scan has read.
  yield* sql`
    CREATE TABLE factory_steering_unheld_scan (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      scanned_through INTEGER NOT NULL
    )
  `;
  // The scan's own state, since upstream prunes old events: runs active at the cursor, and every
  // person's client message seen, so a later edit is never taken for a first commit.
  yield* sql`
    CREATE TABLE factory_steering_unheld_runs (
      run_id TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL,
      user_message_id TEXT
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX factory_steering_unheld_runs_thread ON factory_steering_unheld_runs (thread_id)`;
  yield* sql`
    CREATE TABLE factory_steering_unheld_seen (message_id TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID
  `;
  // Events pruned before the scan read them: a deleted thread's, in its request, or (NULL) all.
  yield* sql`
    CREATE TABLE factory_steering_unheld_gaps (
      gap_id INTEGER PRIMARY KEY AUTOINCREMENT,
      cause TEXT NOT NULL,
      thread_id TEXT,
      request_id TEXT,
      after_sequence INTEGER NOT NULL,
      through_sequence INTEGER NOT NULL,
      detected_at TEXT NOT NULL
    )
  `;
});

// Fable 17:24: each gap shows the period it covers. Upstream stamps, for display; the voiding
// rule decides on the exact sequence range.
const migration0017 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_steering_unheld_gaps ADD COLUMN start_at TEXT`;
  yield* sql`ALTER TABLE factory_steering_unheld_gaps ADD COLUMN end_at TEXT`;
  yield* backfillUnheldGapPeriods;
});

/** Gaps recorded before migration 17 get the period the scan records now, ending at worst at detection. */
export const backfillUnheldGapPeriods = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Only a database with gaps has upstream's event log; steering alone runs without it.
  const unset = yield* sql`SELECT 1 FROM factory_steering_unheld_gaps WHERE end_at IS NULL LIMIT 1`;
  if (unset.length === 0) return;
  yield* sql`
    UPDATE factory_steering_unheld_gaps SET
      start_at = (
        SELECT occurred_at FROM orchestration_events e WHERE e.sequence <= after_sequence
        ORDER BY e.sequence DESC LIMIT 1
      ),
      end_at = COALESCE(
        (SELECT occurred_at FROM orchestration_events e WHERE e.sequence = through_sequence),
        detected_at
      )
    WHERE end_at IS NULL
  `;
});

const migration0018 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Q8 (Fable, 17:46 UTC): a factory steer offered to Claude, tied by its header's command id.
  // Kept past the session, so a resumed session that runs it is still seen (18:08, condition 1).
  yield* sql`
    CREATE TABLE factory_steering_claude_ties (
      prompt_uuid TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL,
      command_id TEXT NOT NULL,
      delivery_id TEXT NOT NULL,
      provider_turn_id TEXT NOT NULL,
      -- 'offered' until its echo ('received') or the turn's result ('queued'); a session end
      -- leaves 'ended', a later echo 'ran', a dropped command 'dropped'.
      state TEXT NOT NULL,
      tied_at TEXT NOT NULL,
      UNIQUE (command_id, delivery_id)
    ) WITHOUT ROWID
  `;
});

// Send again (Fable Q8, 18:08 UTC): the link to the Blocked command a Send replaces, at most one
// per old command, and when the old one still reached the agent afterwards.
const migration0019 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_steering_commands ADD COLUMN resend_of TEXT`;
  yield* sql`ALTER TABLE factory_steering_commands ADD COLUMN duplicate_at TEXT`;
  yield* sql`
    CREATE UNIQUE INDEX factory_steering_commands_resend_of
    ON factory_steering_commands (resend_of) WHERE resend_of IS NOT NULL
  `;
});

// Q4 wiring: the action scan's cursor, each turn item's first start, the agent's citations, and
// turn ends waiting for the scan to pass them.
const migration0020 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE factory_steering_action_scan (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      scanned_through INTEGER NOT NULL
    )
  `;
  // First sighting of each action; no project data (Fable Q4 condition 2).
  yield* sql`
    CREATE TABLE factory_steering_action_items (
      item_id TEXT PRIMARY KEY NOT NULL,
      attempt_id TEXT NOT NULL,
      native_turn_ref TEXT NOT NULL,
      first_sequence INTEGER NOT NULL,
      started_at_ms INTEGER NOT NULL,
      item_type TEXT NOT NULL,
      tool_name TEXT
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX factory_steering_action_items_turn
    ON factory_steering_action_items (attempt_id, native_turn_ref)
  `;
  // revision -1: the id alone. Each row is when the message first carried it.
  yield* sql`
    CREATE TABLE factory_steering_citations (
      item_id TEXT NOT NULL,
      command_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      attempt_id TEXT NOT NULL,
      cited_at_ms INTEGER NOT NULL,
      PRIMARY KEY (item_id, command_id, revision)
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX factory_steering_citations_attempt ON factory_steering_citations (attempt_id)`;
  // Fable Q4: periods the scan could not see; "*" is every request. Kept, so a receipt written
  // after the period was found is still checked against it when its turn is decided.
  yield* sql`
    CREATE TABLE factory_steering_blind_periods (
      scope TEXT NOT NULL,
      source TEXT NOT NULL,
      through_ms INTEGER NOT NULL,
      PRIMARY KEY (scope, source)
    ) WITHOUT ROWID
  `;
  // Fable, 21:21 UTC condition 4: which blind period decided a "not determined" verdict.
  yield* sql`ALTER TABLE factory_steering_applications ADD COLUMN blind_source TEXT`;
  yield* sql`
    CREATE TABLE factory_steering_window_closes (
      attempt_id TEXT NOT NULL,
      turn_epoch INTEGER NOT NULL,
      native_turn_ref TEXT NOT NULL,
      closed_at_ms INTEGER NOT NULL,
      after_sequence INTEGER NOT NULL,
      done INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (attempt_id, turn_epoch)
    ) WITHOUT ROWID
  `;
});

// The open tool wait's own label (for example "npm run build"), shown to the PM as the tool.
const migration0021 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_steering_commands ADD COLUMN wait_label TEXT`;
});

// Fable, 22:50 UTC: whether the agent named the correction in its closed window (condition 2),
// and the hand-offs still unbound when their turn ended, so a later binding never decides them
// (condition 4).
const migration0022 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_steering_applications ADD COLUMN citation_seen INTEGER`;
  yield* sql`
    CREATE TABLE factory_steering_unbound_at_close (
      attempt_id TEXT NOT NULL,
      turn_epoch INTEGER NOT NULL,
      command_id TEXT NOT NULL,
      delivery_id TEXT NOT NULL,
      PRIMARY KEY (attempt_id, turn_epoch, command_id, delivery_id)
    ) WITHOUT ROWID
  `;
});

// B1-13: one escalation per Blocked command, kept across restarts.
const migration0023 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE factory_steering_blocked_escalations (
      command_id TEXT PRIMARY KEY NOT NULL REFERENCES factory_steering_commands(command_id),
      blocked_reason TEXT NOT NULL,
      escalated_by TEXT NOT NULL,
      recipient TEXT NOT NULL,
      escalated_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;
});

// Fable 20:42 UTC, the Stop-hold guard: a delivered Stop holds its step until a new human Send.
const migration0024 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The attempt's latest turn epoch at receipt: a later turn is a restart.
  yield* sql`ALTER TABLE factory_steering_stops ADD COLUMN after_turn_epoch INTEGER`;
  // Each try to deliver a Stop; only the newest records a failure (Sol C3).
  yield* sql`ALTER TABLE factory_steering_stops ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1`;
  // How it settled (Fable 03:51 UTC); only 'interrupt' is an interrupt-delivery timing sample.
  yield* sql`ALTER TABLE factory_steering_stops ADD COLUMN settled_by TEXT`;
  // When its newest try was claimed: startup settles only tries the last process made (Sol E3).
  yield* sql`ALTER TABLE factory_steering_stops ADD COLUMN claimed_at TEXT`;
  // When its turn actually ended (Fable 04:05 UTC): the end of its timing sample.
  yield* sql`ALTER TABLE factory_steering_stops ADD COLUMN run_ended_at TEXT`;
  // What the Send did to the Stop holding its step (Fable, 02:44 UTC), decided at first receipt.
  yield* sql`ALTER TABLE factory_steering_commands ADD COLUMN stop_release_json TEXT`;
  yield* sql`
    CREATE TABLE factory_steering_stop_holds (
      command_id TEXT PRIMARY KEY NOT NULL REFERENCES factory_steering_stops(command_id),
      request_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      stopped_at TEXT NOT NULL,
      -- The last turn the guard accounted for; a turn after it is a restart.
      cursor_attempt_id TEXT NOT NULL,
      cursor_epoch INTEGER NOT NULL,
      -- holding, not_holding or released.
      state TEXT NOT NULL,
      -- Hand-offs beyond reach at the Stop: a first restart before this is inferred to be theirs.
      in_flight_until TEXT,
      inferred_attempt_id TEXT,
      inferred_at TEXT,
      reapplied_attempt_id TEXT,
      reapplied_at TEXT,
      not_holding_attempt_id TEXT,
      not_holding_at TEXT,
      -- A Send naming this Stop, or a newer Stop; null for releaseStop.
      released_by_command TEXT,
      -- The person who lifted it (a Send's author or releaseStop's caller); null for a newer Stop.
      released_by_actor TEXT,
      released_at TEXT,
      escalated_by TEXT,
      escalation_recipient TEXT,
      escalated_at TEXT
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX factory_steering_stop_holds_step
    ON factory_steering_stop_holds (request_id, step_id, state)
  `;
  yield* sql`
    CREATE TABLE factory_steering_stop_in_flight (
      stop_command_id TEXT NOT NULL REFERENCES factory_steering_stops(command_id),
      command_id TEXT NOT NULL REFERENCES factory_steering_commands(command_id),
      PRIMARY KEY (stop_command_id, command_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX factory_steering_stop_in_flight_command
    ON factory_steering_stop_in_flight (command_id)
  `;
});

// Sol F1 (Fable 04:19 UTC): `run_ended_at` is upstream's completion time, or null when upstream
// gave none ("end time unknown"); `run_end_recorded_at` is when the factory saw the turn end.
const migration0025 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_steering_stops ADD COLUMN run_end_recorded_at TEXT`;
  // A failed Stop's notice (Fable 04:19 UTC): open from its latest failure until it is cleared.
  yield* sql`ALTER TABLE factory_steering_stops ADD COLUMN failed_at TEXT`;
  yield* sql`ALTER TABLE factory_steering_stops ADD COLUMN failure_cleared_at TEXT`;
  yield* sql`ALTER TABLE factory_steering_stops ADD COLUMN failure_cleared_cause TEXT`;
  // Who settled the failure (Sol H4): `settled_by` moves on if the same Stop is delivered later.
  yield* sql`ALTER TABLE factory_steering_stops ADD COLUMN failure_settled_by TEXT`;
  // A scheduled task's message the factory refused (Fable 04:21 UTC); the sweep shows it on the
  // thread's step (`surfaced_at`) once the thread has one, since the gate runs below the
  // coordinator and before the factory may have mapped the thread (Sol H3).
  yield* sql`
    CREATE TABLE factory_steering_schedule_refusals (
      command_id TEXT PRIMARY KEY NOT NULL,
      scheduled_task_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      refused_at TEXT NOT NULL,
      surfaced_at TEXT
    ) WITHOUT ROWID
  `;
  // Ends recorded before this were ingest times, not upstream's: their end time is unknown.
  yield* sql`
    UPDATE factory_steering_stops SET run_end_recorded_at = run_ended_at, run_ended_at = NULL
    WHERE run_ended_at IS NOT NULL
  `;
});

// Q4 slice 4b (Fable 20:45 UTC): a bound revision reaches the agent in the header it was delivered
// with, or by one follow-up into the same turn; each is recorded by its hand-off id.
const migration0026 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE factory_steering_delivery_revisions (
      delivery_id TEXT PRIMARY KEY NOT NULL,
      command_id TEXT NOT NULL,
      intent_revision INTEGER NOT NULL
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE factory_steering_revision_followups (
      command_id TEXT PRIMARY KEY NOT NULL,
      delivery_id TEXT NOT NULL UNIQUE,
      intent_revision INTEGER NOT NULL,
      attempt_id TEXT NOT NULL,
      -- The turn the hand-off reached; null when it never had one, so nothing was sent.
      turn_epoch INTEGER,
      state TEXT NOT NULL,
      sent_at TEXT NOT NULL,
      delivered_at TEXT,
      failed_at TEXT,
      failure TEXT
    ) WITHOUT ROWID
  `;
});

const migration0027 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // B1-18: set on a lift from freeze once everything it held is released, so a lift a restart
  // cut short runs again at startup.
  yield* sql`ALTER TABLE factory_steering_control_changes ADD COLUMN lift_completed_at TEXT`;
  // How many times the sweep sent a `target_kept_changing` Send back to routing on its own.
  yield* sql`
    ALTER TABLE factory_steering_commands ADD COLUMN auto_reroutes INTEGER NOT NULL DEFAULT 0
  `;
});

const migration0028 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // B1-14 live continuation: at most one per ended turn. `outcome` is what starting it did:
  // dispatched upstream, refused or errored there, blocked by a Stop, or sent back to routing
  // because the step had already moved to another attempt.
  yield* sql`
    CREATE TABLE factory_steering_continuations (
      attempt_id TEXT NOT NULL,
      turn_epoch INTEGER NOT NULL,
      request_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      outcome TEXT NOT NULL,
      decided_at TEXT NOT NULL,
      -- The hand-offs it carried, as [{commandId, deliveryId}].
      deliveries_json TEXT NOT NULL,
      run_id TEXT,
      queued_ahead_json TEXT NOT NULL DEFAULT '[]',
      linked_attempt_id TEXT,
      linked_at TEXT,
      PRIMARY KEY (attempt_id, turn_epoch)
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX factory_steering_continuations_run ON factory_steering_continuations (run_id)`;
  // When the attempt's run ended: a continuation waits for it, not for a lift (condition (i)4).
  yield* sql`ALTER TABLE factory_steering_turn_ends ADD COLUMN attempt_ended_at TEXT`;
  // Sent back to routing by a continuation ('route', or 'open_turn' for a turn the attempt opened
  // itself); the sweep routes it that way if the process stopped first.
  yield* sql`ALTER TABLE factory_steering_commands ADD COLUMN reroute_owed TEXT`;
  // When upstream began each attempt's first turn: a continuation's hand-offs reach the agent then.
  yield* sql`
    CREATE TABLE factory_steering_attempt_first_turns (
      attempt_id TEXT PRIMARY KEY,
      started_at_ms INTEGER NOT NULL
    ) WITHOUT ROWID
  `;
});

/**
 * § 7 (Fable 18:51 UTC, condition 2): one publish call per tool item, on either binding path. It
 * keeps the item's id, the turn it ran in and a hash of its arguments; never the call's `_meta`.
 */
const migration0029 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE factory_steering_publish_calls (
      turn_item_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      turn_epoch INTEGER NOT NULL,
      publication_hash TEXT NOT NULL,
      -- 'call_id' when the harness named the item, 'match' when the server found it.
      bound_by TEXT NOT NULL,
      harness TEXT NOT NULL,
      bound_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;
});

const migration0030 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Fable 19:53 / 19:59 UTC: who the latest escalation went to when it fired, or why nobody.
  yield* sql`ALTER TABLE factory_steering_holds ADD COLUMN escalation_recipient TEXT`;
  yield* sql`ALTER TABLE factory_steering_holds ADD COLUMN escalation_recipient_missing TEXT`;
});

const migration0031 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Fable 20:13 UTC: the harness's version beside the model and prompt template.
  yield* sql`ALTER TABLE factory_steering_classifications ADD COLUMN runtime_version TEXT`;
});

const migration0032 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Fable 20:36 UTC: why the runner gave no verdict, and the model Claude Code says answered.
  yield* sql`ALTER TABLE factory_steering_classifications ADD COLUMN refusal TEXT`;
  yield* sql`ALTER TABLE factory_steering_classifications ADD COLUMN answered_model TEXT`;
});

const migration0033 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Fable 22:16 UTC condition 7: how long the continuation waited for its Sends' verdicts, in
  // ms; null when it did not wait.
  yield* sql`ALTER TABLE factory_steering_continuations ADD COLUMN classification_wait_ms INTEGER`;
});

const migration0034 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Fable 23:01 UTC (Sol R2-3, option 3c): the hand-offs a continuation was authorized to carry,
  // written with `starting`, so a replay carries exactly those.
  yield* sql`ALTER TABLE factory_steering_turn_ends ADD COLUMN starting_deliveries_json TEXT`;
  // Fable 23:13 UTC (option B, condition 5): times upstream could not say whether it holds one.
  yield* sql`
    ALTER TABLE factory_steering_turn_ends
    ADD COLUMN continuation_check_failures INTEGER NOT NULL DEFAULT 0
  `;
  // Sol R3-2: the continuation's first turn, so a revision follow-up can go into it.
  yield* sql`ALTER TABLE factory_steering_attempt_first_turns ADD COLUMN turn_epoch INTEGER`;
  // Sol R4-6 (Fable 00:21 UTC): first turns recorded before this. The coordinator numbers an
  // attempt's turns from 1, so a first turn is epoch 1 once the attempt has begun one; with no
  // attempt row (a database without the factory's tables included), it stays null.
  const [attempts] = yield* sql<{ readonly found: number }>`
    SELECT COUNT(*) AS found FROM sqlite_master WHERE type = 'table' AND name = 'factory_attempts'
  `;
  if ((attempts?.found ?? 0) === 0) return;
  yield* sql`
    UPDATE factory_steering_attempt_first_turns SET turn_epoch = 1
    WHERE turn_epoch IS NULL AND EXISTS (
      SELECT 1 FROM factory_attempts a
      WHERE a.attempt_id = factory_steering_attempt_first_turns.attempt_id AND a.turn_epoch >= 1
    )
  `;
  // Hand-offs already settled into such a first turn are bound to it, as settleLinked now does.
  yield* sql`
    UPDATE factory_steering_commands
    SET delivery_turn_epoch = (
      SELECT f.turn_epoch FROM factory_steering_attempt_first_turns f
      WHERE f.attempt_id = factory_steering_commands.target_attempt_id
    )
    WHERE EXISTS (
      SELECT 1 FROM factory_steering_continuations k, json_each(k.deliveries_json) d
      JOIN factory_steering_attempt_first_turns f ON f.attempt_id = k.linked_attempt_id
      WHERE k.linked_attempt_id = factory_steering_commands.target_attempt_id
        AND f.turn_epoch IS NOT NULL
        AND json_extract(d.value, '$.commandId') = factory_steering_commands.command_id
        AND json_extract(d.value, '$.deliveryId') = factory_steering_commands.delivery_id
    )
  `;
});

const migration0035 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Sol R5-3 (Fable 00:44 UTC): the hand-off a Stop took as in flight, so clearing the marks of a
  // continuation upstream never held leaves a newer hand-off's mark. Null on older rows.
  yield* sql`ALTER TABLE factory_steering_stop_in_flight ADD COLUMN delivery_id TEXT`;
});

const migration0036 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Sol R1 B1: bind each revision follow-up to the exact original hand-off it clarifies so the
  // provider observer can revalidate that delivery before offering #r<rev>. Null on older rows.
  yield* sql`ALTER TABLE factory_steering_revision_followups ADD COLUMN source_delivery_id TEXT`;
});

const migration0037 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Fable 2026-12-08 22:32 UTC § 2 & condition 7: record which offer path delivered a steer
  // ('direct', 'single_message_with_revision', 'single_message_no_revision',
  // 'fallback_tool_returned', 'fallback_bound_expired'). Null while held or on older rows.
  yield* sql`ALTER TABLE factory_steering_commands ADD COLUMN delivery_path TEXT`;
});

const migration0038 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // B2-10: durable readback lookup key & confirmation timestamp on outbound effects so crash
  // recovery and post-timeout reconciliation always know which remote key to query.
  yield* sql`ALTER TABLE factory_steering_effects ADD COLUMN readback_key TEXT`;
  yield* sql`ALTER TABLE factory_steering_effects ADD COLUMN readback_confirmed_at TEXT`;
});

const migration0039 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // B2-11: indexed request_id column on decision records for chronological per-request queries.
  yield* sql`ALTER TABLE factory_steering_decisions ADD COLUMN request_id TEXT`;
  yield* sql`
    UPDATE factory_steering_decisions
    SET request_id = json_extract(card_json, '$.requestId')
    WHERE request_id IS NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS factory_steering_decisions_by_request
    ON factory_steering_decisions (request_id, opened_at)
  `;
});

const migration0040 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Startup routing failures per Send, so one that keeps failing shows Blocked routing_failed.
  yield* sql`
    ALTER TABLE factory_steering_commands ADD COLUMN route_failures INTEGER NOT NULL DEFAULT 0
  `;
});

const STEERING_MIGRATIONS = {
  "1_SteeringReceiptsAndHolds": migration0001,
  "2_SteeringClassification": migration0002,
  "3_SteeringResolution": migration0003,
  "4_SteeringDecisionsAndStop": migration0004,
  "5_SteeringTemplateUses": migration0005,
  "6_SteeringDelivery": migration0006,
  "7_SteeringOutboundEffects": migration0007,
  "8_SteeringToolWaitClass": migration0008,
  "9_SteeringApplication": migration0009,
  "10_SteeringContinuation": migration0010,
  "11_SteeringDrainControl": migration0011,
  "12_SteeringFreezeHolds": migration0012,
  "13_SteeringActors": migration0013,
  "14_SteeringAnswers": migration0014,
  "15_SteeringAgentSends": migration0015,
  "16_SteeringUnheldSends": migration0016,
  "17_SteeringUnheldGapPeriods": migration0017,
  "18_SteeringClaudeTies": migration0018,
  "19_SteeringResendOf": migration0019,
  "20_SteeringActionScan": migration0020,
  "21_SteeringToolWaitLabel": migration0021,
  "22_SteeringCitationSeen": migration0022,
  "23_SteeringBlockedEscalations": migration0023,
  "24_SteeringStopHolds": migration0024,
  "25_SteeringStopSettlement": migration0025,
  "26_SteeringRevisionFollowUp": migration0026,
  "27_SteeringLiftAndReroute": migration0027,
  "28_SteeringLiveContinuation": migration0028,
  "29_SteeringPublishCalls": migration0029,
  "30_SteeringEscalationRecipient": migration0030,
  "31_SteeringClassifierRuntimeVersion": migration0031,
  "32_SteeringClassifierRefusal": migration0032,
  "33_SteeringContinuationClassificationWait": migration0033,
  "34_SteeringContinuationStartingSet": migration0034,
  "35_SteeringStopInFlightDelivery": migration0035,
  "36_SteeringRevisionFollowUpSourceDelivery": migration0036,
  "37_SteeringDeliveryPath": migration0037,
  "38_SteeringEffectReadbackKey": migration0038,
  "39_SteeringDecisionRequestIndex": migration0039,
  "40_SteeringRouteFailures": migration0040,
};

const loader = Migrator.fromRecord(STEERING_MIGRATIONS);

// Derived from the registered migrations so adding a migration can never leave the ceiling stale.
const LATEST_STEERING_MIGRATION_ID = Math.max(
  ...Object.keys(STEERING_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

const run = Migrator.make({});

/** Read-only, so a current database never takes the write lock (CLI startup runs it too). */
export const hasPendingFactorySteeringMigrations = Effect.fn("hasPendingFactorySteeringMigrations")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${MIGRATIONS_TABLE}
  `;
    if (ledger.length === 0) return true;
    const [latest] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM factory_steering_sql_migrations
  `;
    return (latest?.id ?? 0) < LATEST_STEERING_MIGRATION_ID;
  },
);

export const runFactorySteeringMigrations = Effect.fn("runFactorySteeringMigrations")(function* () {
  return yield* run({ loader, table: MIGRATIONS_TABLE });
});
