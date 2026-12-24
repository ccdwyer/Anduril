import { CommandId } from "@t3tools/contracts/baseSchemas";
import { FactoryAttemptId, FactoryRequestId } from "@t3tools/contracts/factory";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { EVENT_LOG_PRUNED_THROUGH } from "../../persistence/OrchestrationEventStore.ts";
import { readIngestCursor } from "../FactoryIngestor.ts";
import type { SteeringHarness } from "./readOnlyActions.ts";
import * as SteeringApplication from "./SteeringApplication.ts";
import { citationOf } from "./SteeringDeliveredText.ts";
import * as SteeringUpstreamDelivery from "./SteeringUpstreamDelivery.ts";

/**
 * Q4 wiring (Fable, 2026-12-06 20:45 UTC). Reads upstream's turn items in commit order, never past
 * the factory ingestor, and records each action's first sighting and when the agent's own
 * messages first named a command. A turn's verdicts are decided only once the scan has read the
 * event that ended it, so every action, citation and receipt of the turn is in by then.
 */

/** Events read per page; a scan reads pages until it is caught up. */
const PAGE = 500;

/** Turn items that are agent actions. Messages, reasoning, plans and notices are not. */
const ACTION_TYPES = [
  "command_execution",
  "file_change",
  "dynamic_tool",
  "web_search",
  "file_search",
  "subagent",
  "thread_created",
];

export class SteeringActionScanError extends Schema.TaggedError<SteeringActionScanError>()(
  "SteeringActionScanError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Steering action scan failed.";
  }
}

/** The harness an attempt runs on, for the read-only list. */
export class SteeringActionHarness extends Context.Service<
  SteeringActionHarness,
  {
    readonly harnessOf: (
      attemptId: FactoryAttemptId,
    ) => Effect.Effect<SteeringHarness | null, SteeringActionScanError>;
  }
>()("t3/factory/steering/SteeringActionScan/SteeringActionHarness") {}

/** From the attempt's upstream run, as routing reads it. */
export const layerHarness = Layer.effect(
  SteeringActionHarness,
  Effect.gen(function* () {
    const port = yield* SteeringUpstreamDelivery.makePort;
    return {
      harnessOf: Effect.fn("SteeringActionHarness.harnessOf")(
        function* (attemptId) {
          const target = yield* port.target(attemptId);
          const driver = target === null ? null : yield* port.driverOf(target);
          return driver === "claudeAgent" ? "claudeAgent" : driver === "codex" ? "codex" : null;
        },
        Effect.mapError((cause) => new SteeringActionScanError({ cause })),
      ),
    };
  }),
);

export class SteeringActionScan extends Context.Service<
  SteeringActionScan,
  {
    /** Feeds the observer everything committed since the last scan, up to the ingestor. */
    readonly scan: Effect.Effect<void, SteeringActionScanError>;
    /**
     * Steering's turn-end hook, inside the ingest step of the event that ends the turn: the turn
     * is decided once the scan has read through that event.
     */
    readonly requestClose: (input: {
      readonly attemptId: FactoryAttemptId;
      readonly turnEpoch: number;
      readonly nativeTurnRef: string;
    }) => Effect.Effect<void, SteeringActionScanError>;
  }
>()("t3/factory/steering/SteeringActionScan") {}

interface ItemRow {
  readonly sequence: number;
  readonly thread_id: string;
  readonly item_id: string;
  readonly item_type: string;
  readonly provider_turn_id: string | null;
  readonly started_at: string | null;
  readonly updated_at: string;
  readonly tool_name: string | null;
  readonly text: string | null;
}

interface SightingRow {
  readonly item_id: string;
  readonly first_sequence: number;
  readonly started_at_ms: number;
  readonly item_type: string;
  readonly tool_name: string | null;
}

/** An id-only citation; any other row is one intent revision the message named. */
const ID_ONLY = -1;
/** The blind-period scope that covers every request. */
const ALL_REQUESTS = "*";

const millisOf = (iso: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(iso));

/**
 * The prune marker's time as the last millisecond it can stand for: a time written in whole
 * seconds, or tenths, covers the rest of that unit (Fable, 21:21 UTC condition 1). Null when it
 * cannot be read.
 */
const prunedAtMs = (value: unknown): number | null => {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  const digits = /T\d{2}:\d{2}:\d{2}(?:\.(\d+))?/.exec(value)?.[1]?.length ?? 0;
  return digits >= 3 ? ms : ms + 10 ** (3 - digits) - 1;
};

export const layer = Layer.effect(
  SteeringActionScan,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const application = yield* SteeringApplication.SteeringApplication;
    const harnesses = yield* SteeringActionHarness;
    const enabled = yield* Config.Boolean("T3CODE_FACTORY").pipe(Config.withDefault(false));
    const scanning = yield* Semaphore.make(1);
    const ingestCursor = readIngestCursor().pipe(Effect.provideService(SqlClient.SqlClient, sql));

    const page = (after: number, through: number) => sql<ItemRow>`
      SELECT e.sequence, e.stream_id AS thread_id,
             json_extract(e.payload_json, '$.id') AS item_id,
             json_extract(e.payload_json, '$.type') AS item_type,
             json_extract(e.payload_json, '$.providerTurnId') AS provider_turn_id,
             json_extract(e.payload_json, '$.startedAt') AS started_at,
             json_extract(e.payload_json, '$.updatedAt') AS updated_at,
             json_extract(e.payload_json, '$.toolName') AS tool_name,
             json_extract(e.payload_json, '$.text') AS text
      FROM orchestration_events e
      WHERE e.sequence > ${after} AND e.sequence <= ${through}
        AND e.aggregate_kind = 'thread' AND e.event_type = 'turn-item.updated'
        AND json_extract(e.payload_json, '$.type') IN ${sql.in([...ACTION_TYPES, "assistant_message"])}
      ORDER BY e.sequence
      LIMIT ${PAGE}
    `;

    /** The attempt whose turn the item ran in, as the ingestor recorded that turn; else null. */
    const attemptOf = Effect.fn("SteeringActionScan.attemptOf")(function* (
      item: ItemRow & { readonly provider_turn_id: string },
    ) {
      const [placed] = yield* sql<{ readonly request_id: string; readonly step_id: string }>`
        SELECT request_id, step_id FROM factory_threads WHERE thread_id = ${item.thread_id}
      `;
      // A request's root thread may have no placement row: it is its own request.
      const requestId = placed?.request_id ?? item.thread_id;
      const stepId = placed?.step_id ?? `step:${item.thread_id}`;
      const [turn] = yield* sql<{ readonly attempt_id: string }>`
        SELECT t.attempt_id FROM factory_turns t
        JOIN factory_attempts a ON a.attempt_id = t.attempt_id
        WHERE t.native_turn_ref = ${item.provider_turn_id} AND a.request_id = ${requestId}
          AND a.step_id = ${stepId}
        ORDER BY a.lease_fence DESC LIMIT 1
      `;
      return turn === undefined ? null : turn.attempt_id;
    });

    /**
     * The agent's own message, as it stands at this update: each command handed to its attempt
     * that it names, and each revision it names with it, from the first update that carried
     * them. A name the message no longer carries, such as a partial id that grew, is dropped.
     */
    const recordCitations = Effect.fn("SteeringActionScan.recordCitations")(function* (
      item: ItemRow,
      attemptId: string,
    ) {
      const atMs = millisOf(item.updated_at);
      const commands = yield* sql<{ readonly command_id: string }>`
        SELECT command_id FROM factory_steering_commands
        WHERE target_attempt_id = ${attemptId} AND delivery_id IS NOT NULL
      `;
      for (const { command_id } of commands) {
        const citation = citationOf(item.text ?? "", command_id);
        const named = citation === null ? [] : [ID_ONLY, ...new Set(citation.revisions)];
        yield* sql`
          DELETE FROM factory_steering_citations
          WHERE item_id = ${item.item_id} AND command_id = ${command_id}
            AND revision NOT IN ${sql.in(named.length === 0 ? [ID_ONLY - 1] : named)}
        `;
        for (const revision of named) {
          yield* sql`
            INSERT INTO factory_steering_citations (
              item_id, command_id, revision, attempt_id, cited_at_ms
            ) VALUES (${item.item_id}, ${command_id}, ${revision}, ${attemptId}, ${atMs})
            ON CONFLICT DO NOTHING
          `;
        }
      }
    });

    /** An action's first sighting: when it began, its turn, and what kind it is. */
    const recordSighting = (
      item: ItemRow & { readonly provider_turn_id: string },
      attemptId: string,
    ) =>
      sql`
        INSERT INTO factory_steering_action_items (
          item_id, attempt_id, native_turn_ref, first_sequence, started_at_ms, item_type, tool_name
        ) VALUES (
          ${item.item_id}, ${attemptId}, ${item.provider_turn_id}, ${item.sequence},
          ${millisOf(item.started_at ?? item.updated_at)}, ${item.item_type}, ${item.tool_name}
        )
        ON CONFLICT (item_id) DO NOTHING
      `;

    /**
     * Records a blind period and decides what it already covers; `null` is every request. A
     * period only extends, never shrinks.
     */
    const blind = Effect.fn("SteeringActionScan.blind")(function* (
      requestId: FactoryRequestId | null,
      throughMs: number,
      source: SteeringApplication.SteeringBlindSource,
    ) {
      yield* sql`
        INSERT INTO factory_steering_blind_periods (scope, source, through_ms)
        VALUES (${requestId ?? ALL_REQUESTS}, ${source}, ${throughMs})
        ON CONFLICT (scope, source) DO UPDATE SET through_ms = MAX(through_ms, excluded.through_ms)
      `;
      yield* application.markUndetermined({ requestId, throughMs, source });
    });

    type Close = {
      readonly attempt_id: string;
      readonly turn_epoch: number;
      readonly native_turn_ref: string;
      readonly closed_at_ms: number;
      readonly boundary: number;
    };

    /**
     * The ended turn's actions, in the order they began, then its window. Only items the scan
     * read in that turn's native turn and by the event that ended it count. A hand-off whose
     * receipt was written after a blind period was found, but delivered within it, is still
     * not determined.
     */
    const decideTurn = Effect.fn("SteeringActionScan.decideTurn")(function* (close: Close) {
      const attemptId = FactoryAttemptId.make(close.attempt_id);
      const periods = yield* sql<{
        readonly scope: string;
        readonly source: SteeringApplication.SteeringBlindSource;
        readonly through_ms: number;
      }>`
        SELECT p.scope, p.source, p.through_ms FROM factory_steering_blind_periods p
        WHERE p.scope = ${ALL_REQUESTS} OR p.scope IN (
          SELECT request_id FROM factory_attempts WHERE attempt_id = ${close.attempt_id}
        )
      `;
      for (const period of periods) {
        yield* application.markUndetermined({
          requestId: period.scope === ALL_REQUESTS ? null : FactoryRequestId.make(period.scope),
          throughMs: period.through_ms,
          source: period.source,
        });
      }
      const sightings = yield* sql<SightingRow>`
        SELECT item_id, first_sequence, started_at_ms, item_type, tool_name
        FROM factory_steering_action_items
        WHERE attempt_id = ${close.attempt_id} AND native_turn_ref = ${close.native_turn_ref}
          AND first_sequence <= ${close.boundary}
        ORDER BY started_at_ms, first_sequence
      `;
      const harness = sightings.length === 0 ? null : yield* harnesses.harnessOf(attemptId);
      if (harness !== null) {
        const citations = (yield* sql<{
          readonly command_id: string;
          readonly revision: number;
          readonly cited_at_ms: number;
        }>`
          SELECT command_id, revision, cited_at_ms FROM factory_steering_citations
          WHERE attempt_id = ${close.attempt_id}
        `).map((row) => ({
          commandId: CommandId.make(row.command_id),
          revisions: row.revision === ID_ONLY ? [] : [row.revision],
          citedAtMs: row.cited_at_ms,
        }));
        for (const sighting of sightings) {
          // Project data: read back for the checker, never stored or exported (condition 2).
          const [touched] = yield* sql<{ readonly file_name: string | null }>`
            SELECT json_extract(payload_json, '$.fileName') AS file_name
            FROM orchestration_events WHERE sequence = ${sighting.first_sequence}
          `;
          yield* application.observeAction(
            {
              attemptId,
              actionId: sighting.item_id,
              startedAtMs: sighting.started_at_ms,
              harness,
              itemType: sighting.item_type,
              toolName: sighting.tool_name,
              touchedPaths: typeof touched?.file_name === "string" ? [touched.file_name] : [],
              citations,
            },
            close.turn_epoch,
          );
        }
      }
      yield* application.closeWindow({
        attemptId,
        closedAtMs: close.closed_at_ms,
        turnEpoch: close.turn_epoch,
      });
      yield* sql`
        UPDATE factory_steering_window_closes SET done = 1
        WHERE attempt_id = ${close.attempt_id} AND turn_epoch = ${close.turn_epoch}
      `;
    });

    /**
     * Threads deleted upstream, also ahead of the ingestor: their items may be purged already,
     * so their request's hand-offs delivered by the deletion cannot be decided.
     */
    const blindDeletions = Effect.fn("SteeringActionScan.blindDeletions")(function* (
      after: number,
    ) {
      const deletions = yield* sql<{ readonly thread_id: string; readonly occurred_at: string }>`
        SELECT stream_id AS thread_id, MIN(occurred_at) AS occurred_at FROM orchestration_events
        WHERE sequence > ${after} AND aggregate_kind = 'thread' AND event_type = 'thread.deleted'
        GROUP BY stream_id
      `;
      for (const { thread_id, occurred_at } of deletions) {
        const [placed] = yield* sql<{ readonly request_id: string }>`
          SELECT request_id FROM factory_threads WHERE thread_id = ${thread_id}
        `;
        yield* blind(
          FactoryRequestId.make(placed?.request_id ?? thread_id),
          millisOf(occurred_at),
          "deletion",
        );
      }
    });

    /** Reads one page; false once caught up. Its writes and cursor commit together. */
    const scanPage = sql.withTransaction(
      Effect.gen(function* () {
        const ingested = yield* ingestCursor;
        const [cursor] = yield* sql<{ readonly scanned_through: number }>`
          SELECT scanned_through FROM factory_steering_action_scan WHERE id = 1
        `;
        // Scanning starts where the factory's ingest stands. It never saw what came before, so
        // every hand-off delivered by now, and any turn that already ended, is not determined.
        if (cursor === undefined) {
          yield* sql`
            INSERT INTO factory_steering_action_scan (id, scanned_through) VALUES (1, ${ingested})
          `;
          yield* blind(null, DateTime.toEpochMillis(yield* DateTime.now), "start");
          return true;
        }
        // Upstream publishes how far it pruned, stamped with the pass's start, before it deletes
        // anything (ProjectionMaintenance.pruneEventStore).
        const [pruned] = yield* sql<{
          readonly last_sequence: number;
          readonly updated_at: unknown;
        }>`
          SELECT last_sequence, updated_at FROM orchestration_v2_projection_metadata
          WHERE projection_name = ${EVENT_LOG_PRUNED_THROUGH}
        `;
        if (pruned !== undefined && pruned.last_sequence > cursor.scanned_through) {
          // Fable, 21:21 UTC: every pruned event committed before the prune ran, so its time ends
          // the period. A marker time the scan cannot read falls back to its own clock.
          const ranAtMs = prunedAtMs(pruned.updated_at);
          yield* blind(null, ranAtMs ?? DateTime.toEpochMillis(yield* DateTime.now), "prune");
          yield* sql`
            UPDATE factory_steering_action_scan SET scanned_through = ${pruned.last_sequence}
            WHERE id = 1
          `;
          return true;
        }
        yield* blindDeletions(cursor.scanned_through);
        const items = yield* page(cursor.scanned_through, ingested);
        const more = items.length === PAGE;
        const through = more ? (items.at(-1)?.sequence ?? cursor.scanned_through) : ingested;
        // Turns whose ending event this page reaches. The ingestor applies each upstream event in
        // its own step, so that event is the first one after the hook's cursor.
        const closes = yield* sql<Close>`
          SELECT c.attempt_id, c.turn_epoch, c.native_turn_ref, c.closed_at_ms,
                 (SELECT MIN(e.sequence) FROM orchestration_events e
                  WHERE e.sequence > c.after_sequence) AS boundary
          FROM factory_steering_window_closes c
          WHERE c.done = 0 AND c.after_sequence < ${through}
          ORDER BY c.after_sequence
        `;
        // In commit order: a turn is decided from what was committed by its ending event, before
        // anything committed after it.
        const pending = [...closes];
        for (const item of items) {
          while (pending[0] !== undefined && pending[0].boundary < item.sequence) {
            yield* decideTurn(pending[0]);
            pending.shift();
          }
          if (item.provider_turn_id === null) continue;
          const turnItem = { ...item, provider_turn_id: item.provider_turn_id };
          const attemptId = yield* attemptOf(turnItem);
          if (attemptId === null) continue;
          if (item.item_type === "assistant_message") yield* recordCitations(item, attemptId);
          else yield* recordSighting(turnItem, attemptId);
        }
        for (const close of pending) yield* decideTurn(close);
        yield* sql`
          UPDATE factory_steering_action_scan
          SET scanned_through = MAX(scanned_through, ${through}) WHERE id = 1
        `;
        return more;
      }),
    );

    const scanOnce = Effect.gen(function* () {
      while (yield* scanPage) {}
    });

    return SteeringActionScan.of({
      scan: enabled
        ? scanning
            .withPermits(1)(scanOnce)
            .pipe(
              Effect.mapError((cause) => new SteeringActionScanError({ cause })),
              Effect.withSpan("SteeringActionScan.scan"),
            )
        : Effect.void,
      requestClose: Effect.fn("SteeringActionScan.requestClose")(
        function* ({ attemptId, turnEpoch, nativeTurnRef }) {
          // Inside the ingest step of the ending event, so the cursor still stands before it.
          const after = yield* ingestCursor;
          const closedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
          yield* sql`
            INSERT INTO factory_steering_window_closes (
              attempt_id, turn_epoch, native_turn_ref, closed_at_ms, after_sequence
            ) VALUES (${attemptId}, ${turnEpoch}, ${nativeTurnRef}, ${closedAtMs}, ${after})
            ON CONFLICT (attempt_id, turn_epoch) DO NOTHING
          `;
          yield* application.recordUnboundAtClose({ attemptId, turnEpoch, closedAtMs });
        },
        Effect.mapError((cause) => new SteeringActionScanError({ cause })),
      ),
    });
  }),
);
