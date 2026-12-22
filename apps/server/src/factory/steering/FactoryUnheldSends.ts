import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { EVENT_LOG_PRUNED_THROUGH } from "../../persistence/OrchestrationEventStore.ts";
import { ACTIVE_RUN_STATES, makeRequestOf } from "./requestMembership.ts";

/**
 * Fable Q10, 15:52 UTC: finds afterwards the Sends the stock-Send gate cannot see. A person's
 * client message (web or mobile) that upstream committed while another run of its request was
 * active, read in upstream's event order. Steers and agent messages have other sources. A
 * person's answer keeps their client, so it is told apart by its thread's question, not its id.
 */

/** Events read per page; a scan reads pages until it is caught up. */
const PAGE = 500;

export interface UnheldSend {
  readonly messageId: string;
  readonly threadId: string;
  readonly requestId: string;
  readonly committedAt: string;
  readonly activeRunId: string;
}

export interface UnheldSendGap {
  /** Why the scan was blind: pruning passed its cursor, or a thread was deleted and purged. */
  readonly cause: "pruned" | "thread-deleted";
  /** The deleted thread whose events were purged, or null when every thread's were. */
  readonly threadId: string | null;
  /** The deleted thread's request; null when every request was blind. */
  readonly requestId: string | null;
  /** Blind after this event and through that one: the exact range a trial is voided by. */
  readonly afterSequence: number;
  readonly throughSequence: number;
  /** The last time the scan is known to have seen; null when no earlier event survives. */
  readonly startAt: string | null;
  /** When the blind period ended: the last event in it, or the detection when none is left. */
  readonly endAt: string;
  readonly detectedAt: string;
}

export class FactoryUnheldSends extends Context.Service<
  FactoryUnheldSends,
  {
    /** Records unheld Sends among messages committed since the last scan. */
    readonly scan: Effect.Effect<void, SqlError.SqlError>;
    /** Every recorded unheld Send, in commit order. Each one voids a scored trial. */
    readonly all: Effect.Effect<ReadonlyArray<UnheldSend>, SqlError.SqlError>;
    /** Event ranges the scan could not read because upstream pruned them; a trial overlapping one is void. */
    readonly gaps: Effect.Effect<ReadonlyArray<UnheldSendGap>, SqlError.SqlError>;
  }
>()("t3/factory/steering/FactoryUnheldSends") {}

export const layer = Layer.effect(
  FactoryUnheldSends,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const enabled = yield* Config.Boolean("T3CODE_FACTORY").pipe(Config.withDefault(false));
    const requestOf = yield* makeRequestOf;
    const scanning = yield* Semaphore.make(1);

    const all = sql<{
      readonly message_id: string;
      readonly thread_id: string;
      readonly request_id: string;
      readonly committed_at: string;
      readonly active_run_id: string;
    }>`
      SELECT message_id, thread_id, request_id, committed_at, active_run_id
      FROM factory_steering_unheld_sends ORDER BY sequence
    `.pipe(
      Effect.map((rows) =>
        rows.map((row): UnheldSend => ({
          messageId: row.message_id,
          threadId: row.thread_id,
          requestId: row.request_id,
          committedAt: row.committed_at,
          activeRunId: row.active_run_id,
        })),
      ),
    );

    /** Run changes and a person's client messages after `after`, in upstream's commit order. */
    const page = (after: number) => sql<{
      readonly sequence: number;
      readonly thread_id: string;
      readonly event_type: string;
      readonly id: string;
      readonly status: string | null;
      readonly user_message_id: string | null;
      readonly occurred_at: string;
    }>`
      SELECT e.sequence, e.stream_id AS thread_id, e.event_type, e.occurred_at,
             json_extract(e.payload_json, '$.id') AS id,
             json_extract(e.payload_json, '$.status') AS status,
             json_extract(e.payload_json, '$.userMessageId') AS user_message_id
      FROM orchestration_events e
      WHERE e.sequence > ${after} AND e.aggregate_kind = 'thread'
        AND (
          (
            e.event_type IN ('run.created', 'run.updated')
            -- A deleted thread's runs ended; its purge keeps only their running events.
            AND NOT EXISTS (
              SELECT 1 FROM factory_steering_unheld_gaps g WHERE g.thread_id = e.stream_id
            )
          )
          OR (
            e.event_type = 'message.updated'
            AND json_extract(e.payload_json, '$.role') = 'user'
            AND json_extract(e.payload_json, '$.creationSource') IN ('web', 'mobile')
            -- A schedule's prompt keeps its author's source, but no person sent it then.
            AND json_extract(e.payload_json, '$.scheduledTaskId') IS NULL
            -- An answer to a question of the same thread. A sender can choose the id, not the
            -- question; upstream drops a thread's questions only with the thread, a gap here.
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runtime_requests r
              WHERE substr(json_extract(e.payload_json, '$.id'), 1, 13) = 'async-answer:'
                AND r.runtime_request_id = substr(json_extract(e.payload_json, '$.id'), 14)
                AND r.thread_id = e.stream_id
            )
          )
        )
      ORDER BY e.sequence
      LIMIT ${PAGE}
    `;

    // Upstream prunes old events, terminal run changes and first commits included, so the scan
    // keeps its own state: the active runs, and every client message it has seen. A snapshot of
    // upstream's projection fills it, at the first scan and whenever pruning outran the cursor.
    const seed = Effect.gen(function* () {
      yield* sql`DELETE FROM factory_steering_unheld_runs`;
      yield* sql`
        INSERT INTO factory_steering_unheld_runs (run_id, thread_id, user_message_id)
        SELECT run_id, thread_id, json_extract(payload_json, '$.userMessageId')
        FROM orchestration_v2_projection_runs WHERE status IN ${sql.in(ACTIVE_RUN_STATES)}
      `;
      yield* sql`
        INSERT INTO factory_steering_unheld_seen (message_id)
        SELECT message_id FROM orchestration_v2_projection_messages
        WHERE role = 'user'
          AND json_extract(payload_json, '$.creationSource') IN ('web', 'mobile')
        ON CONFLICT (message_id) DO NOTHING
      `;
      const [head] = yield* sql<{ readonly sequence: number }>`
        SELECT COALESCE(MAX(sequence), 0) AS sequence FROM orchestration_events
      `;
      return head?.sequence ?? 0;
    });

    const start = sql.withTransaction(
      Effect.gen(function* () {
        const head = yield* seed;
        yield* sql`INSERT INTO factory_steering_unheld_scan (id, scanned_through) VALUES (1, ${head})`;
      }),
    );

    // A gap's period, from upstream's stamps: the last surviving event at or before its start,
    // and its last event, or the detection when the pruner took that one too.
    const startOf = (after: number) => sql`(
      SELECT occurred_at FROM orchestration_events WHERE sequence <= ${after}
      ORDER BY sequence DESC LIMIT 1
    )`;
    const endOf = (through: number, now: string) => sql`COALESCE(
      (SELECT occurred_at FROM orchestration_events WHERE sequence = ${through}), ${now}
    )`;

    /** Reads one page; false once caught up. Its state and cursor commit together. */
    const scanPage = sql.withTransaction(
      Effect.gen(function* () {
        const now = DateTime.formatIso(yield* DateTime.now);
        const [cursor] = yield* sql<{ readonly scanned_through: number }>`
          SELECT scanned_through FROM factory_steering_unheld_scan WHERE id = 1
        `;
        if (cursor === undefined) return false;
        // Upstream publishes how far it pruned before it deletes anything.
        const [pruned] = yield* sql<{ readonly last_sequence: number }>`
          SELECT last_sequence FROM orchestration_v2_projection_metadata
          WHERE projection_name = ${EVENT_LOG_PRUNED_THROUGH}
        `;
        if (pruned !== undefined && pruned.last_sequence > cursor.scanned_through) {
          const head = Math.max(yield* seed, pruned.last_sequence);
          yield* sql`
            INSERT INTO factory_steering_unheld_gaps (
              cause, thread_id, after_sequence, through_sequence, start_at, end_at, detected_at
            ) VALUES (
              'pruned', NULL, ${cursor.scanned_through}, ${head},
              ${startOf(cursor.scanned_through)}, ${endOf(head, now)}, ${now}
            )
          `;
          yield* sql`UPDATE factory_steering_unheld_scan SET scanned_through = ${head} WHERE id = 1`;
          return true;
        }
        const [head] = yield* sql<{ readonly sequence: number }>`
          SELECT COALESCE(MAX(sequence), 0) AS sequence FROM orchestration_events
        `;
        // Upstream purges a deleted thread's events at once, inside the published boundary, and
        // keeps the deletion. So before reading on, every unread deletion ends that thread's runs
        // and makes its request blind from this cursor: a run's end or a Send may be gone.
        const deletions = yield* sql<{ readonly thread_id: string; readonly sequence: number }>`
          SELECT e.stream_id AS thread_id, MAX(e.sequence) AS sequence FROM orchestration_events e
          WHERE e.sequence > ${cursor.scanned_through} AND e.aggregate_kind = 'thread'
            AND e.event_type = 'thread.deleted'
            AND NOT EXISTS (
              SELECT 1 FROM factory_steering_unheld_gaps g WHERE g.thread_id = e.stream_id
            )
          -- The purge can turn a later head event into a second marker: one gap per deletion.
          GROUP BY e.stream_id
          ORDER BY sequence
        `;
        for (const deletion of deletions) {
          yield* sql`DELETE FROM factory_steering_unheld_runs WHERE thread_id = ${deletion.thread_id}`;
          const request = yield* requestOf(deletion.thread_id);
          // Upstream keeps a deleted thread's lineage, so a thread it still knows outside any
          // request was a stock thread. One it no longer knows leaves every request blind.
          if (request === null) {
            const known = yield* sql`
              SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = ${deletion.thread_id}
            `;
            if (known.length > 0) continue;
          }
          yield* sql`
            INSERT INTO factory_steering_unheld_gaps (
              cause, thread_id, request_id, after_sequence, through_sequence, start_at, end_at,
              detected_at
            ) VALUES (
              'thread-deleted', ${deletion.thread_id}, ${request?.requestId ?? null},
              ${cursor.scanned_through}, ${deletion.sequence}, ${startOf(cursor.scanned_through)},
              ${endOf(deletion.sequence, now)}, ${now}
            )
          `;
        }
        const events = yield* page(cursor.scanned_through);
        for (const event of events) {
          if (event.event_type !== "message.updated") {
            yield* event.status !== null && ACTIVE_RUN_STATES.includes(event.status)
              ? sql`
                  INSERT INTO factory_steering_unheld_runs (run_id, thread_id, user_message_id)
                  VALUES (${event.id}, ${event.thread_id}, ${event.user_message_id})
                  ON CONFLICT (run_id) DO NOTHING
                `
              : sql`DELETE FROM factory_steering_unheld_runs WHERE run_id = ${event.id}`;
            continue;
          }
          // Only a message's first commit is a Send; a later update of it is an edit.
          const first = yield* sql`
            INSERT INTO factory_steering_unheld_seen (message_id) VALUES (${event.id})
            ON CONFLICT (message_id) DO NOTHING RETURNING message_id
          `;
          if (first.length === 0) continue;
          const request = yield* requestOf(event.thread_id);
          if (request === null) continue;
          // Another run of the request active at this commit; the message's own run aside.
          const [active] = yield* sql<{ readonly run_id: string }>`
            SELECT run_id FROM factory_steering_unheld_runs
            WHERE thread_id IN ${sql.in(request.threadIds)}
              AND user_message_id IS NOT ${event.id}
            ORDER BY run_id LIMIT 1
          `;
          if (active === undefined) continue;
          yield* sql`
            INSERT INTO factory_steering_unheld_sends (
              message_id, thread_id, request_id, sequence, committed_at, active_run_id, detected_at
            ) VALUES (
              ${event.id}, ${event.thread_id}, ${request.requestId}, ${event.sequence},
              ${event.occurred_at}, ${active.run_id}, ${now}
            )
          `;
        }
        // Caught up: nothing after the last match concerns the scan, so the cursor moves to the
        // head and pruning cannot overtake it while the scan keeps running.
        const more = events.length === PAGE;
        const through = more ? (events.at(-1)?.sequence ?? 0) : (head?.sequence ?? 0);
        yield* sql`
          UPDATE factory_steering_unheld_scan
          SET scanned_through = MAX(scanned_through, ${through}) WHERE id = 1
        `;
        return more;
      }),
    );

    const scanOnce = Effect.gen(function* () {
      const [cursor] = yield* sql`SELECT 1 FROM factory_steering_unheld_scan WHERE id = 1`;
      // Detection starts when the factory first scans; earlier messages predate its rules.
      if (cursor === undefined) return yield* start;
      while (yield* scanPage) {}
    });

    return FactoryUnheldSends.of({
      scan: enabled
        ? scanning.withPermits(1)(scanOnce).pipe(Effect.withSpan("FactoryUnheldSends.scan"))
        : Effect.void,
      all,
      gaps: sql<{
        readonly cause: "pruned" | "thread-deleted";
        readonly thread_id: string | null;
        readonly request_id: string | null;
        readonly after_sequence: number;
        readonly through_sequence: number;
        readonly start_at: string | null;
        readonly end_at: string;
        readonly detected_at: string;
      }>`
        SELECT cause, thread_id, request_id, after_sequence, through_sequence, start_at, end_at,
          detected_at
        FROM factory_steering_unheld_gaps ORDER BY gap_id
      `.pipe(
        Effect.map((rows) =>
          rows.map((row): UnheldSendGap => ({
            cause: row.cause,
            threadId: row.thread_id,
            requestId: row.request_id,
            afterSequence: row.after_sequence,
            throughSequence: row.through_sequence,
            startAt: row.start_at,
            endAt: row.end_at,
            detectedAt: row.detected_at,
          })),
        ),
      ),
    });
  }),
);
