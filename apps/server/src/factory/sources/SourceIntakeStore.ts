// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 for deterministic source request ids and snapshot digests.
import * as NodeCrypto from "node:crypto";

import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { SourceEvent, SourceEventKind, SourceSender, SourceSnapshot } from "./SourceEvents.ts";
import type { SenderResolution } from "./SourceIdentity.ts";

export class SourceIntakeStoreError extends Schema.TaggedError<SourceIntakeStoreError>()(
  "SourceIntakeStoreError",
  { message: Schema.String },
) {}

export type SourceEventOutcome =
  | "opened_thread"
  | "applied"
  | "stale"
  /** A comment on a thread the factory does not track yet; it attaches if the thread opens. */
  | "held"
  /** A comment recorded on a tracked thread; comments never change the thread's scope. */
  | "attached"
  | "no_thread"
  /** The sender is not a member who may submit work. Recorded, never acted on. */
  | "refused";

export interface RecordSourceEventResult {
  readonly outcome: SourceEventOutcome;
  /** True when this exact source event was already recorded; the first answer is returned. */
  readonly replayed: boolean;
  readonly sourceRequestId: string | null;
  /** The plain-words reason when the sender was refused. */
  readonly refusal: string | null;
}

export interface SourceThread {
  readonly threadKey: string;
  readonly sourceRequestId: string;
  /** The newest issue event (or Slack opening mention); comments never take this place. */
  readonly currentEventKey: string;
  readonly snapshot: SourceSnapshot;
  readonly sourceUrl: string | null;
  /** The member whose event is the current scope. */
  readonly currentSenderActorId: string;
  /** The member whose event opened the thread. */
  readonly openedByActorId: string;
  /** The opening event, which a request starts from; later scope changes are revisions. */
  readonly opening: {
    readonly eventKey: string;
    readonly snapshot: SourceSnapshot;
    readonly sourceUrl: string | null;
  };
}

export interface StoredSourceEvent {
  readonly eventKey: string;
  readonly kind: SourceEventKind;
  readonly sender: SourceSender;
  readonly sourceOrderMs: number;
  readonly snapshot: SourceSnapshot;
  readonly outcome: SourceEventOutcome;
}

const SnapshotJson = Schema.fromJsonString(
  Schema.Struct({
    title: Schema.NullOr(Schema.String),
    body: Schema.String,
    state: Schema.Literals(["open", "closed"]),
    bug: Schema.optionalKey(Schema.Literal(true)),
  }),
);
const encodeSnapshot = Schema.encodeEffect(SnapshotJson);
const decodeSnapshot = Schema.decodeUnknownEffect(SnapshotJson);

const sha256 = (value: string): string =>
  NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");

// Deterministic, so two racing first deliveries for one thread agree on the request.
export const sourceRequestIdFor = (projectId: ProjectId, threadKey: string): string =>
  `source-request:${sha256(`${projectId}\u0000${threadKey}`).slice(0, 32)}`;

interface Ordered {
  readonly orderMs: number;
  readonly eventKey: string;
}

/** Source order, with the event key as a tiebreak so every arrival order picks the same current event. */
const isNewer = (candidate: Ordered, current: Ordered): boolean =>
  candidate.orderMs !== current.orderMs
    ? candidate.orderMs > current.orderMs
    : candidate.eventKey > current.eventKey;

export class SourceIntakeStore extends Context.Service<
  SourceIntakeStore,
  {
    readonly recordEvent: (input: {
      readonly projectId: ProjectId;
      readonly event: SourceEvent;
      readonly sender: SenderResolution;
      readonly receivedAtMs: number;
    }) => Effect.Effect<RecordSourceEventResult, SourceIntakeStoreError>;
    readonly getThread: (
      projectId: ProjectId,
      threadKey: string,
    ) => Effect.Effect<SourceThread | null, SourceIntakeStoreError>;
    readonly listEvents: (
      projectId: ProjectId,
      threadKey: string,
    ) => Effect.Effect<ReadonlyArray<StoredSourceEvent>, SourceIntakeStoreError>;
  }
>()("t3/factory/sources/SourceIntakeStore") {}

const storeError = (cause: unknown) =>
  new SourceIntakeStoreError({
    message: cause instanceof Error ? cause.message : "Source intake storage failed.",
  });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const recordEvent: SourceIntakeStore["Service"]["recordEvent"] = Effect.fn(
    "SourceIntakeStore.recordEvent",
  )(function* ({ projectId, event, sender, receivedAtMs }) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [existing] = yield* sql<{
            readonly outcome: SourceEventOutcome;
            readonly sourceRequestId: string | null;
            readonly refusal: string | null;
          }>`SELECT outcome, source_request_id AS sourceRequestId, refusal_message AS refusal
             FROM factory_source_events
             WHERE project_id = ${projectId} AND event_key = ${event.eventKey}`;
          if (existing) return { ...existing, replayed: true };

          const [thread] = yield* sql<{
            readonly sourceRequestId: string;
            readonly eventKey: string;
            readonly orderMs: number;
          }>`SELECT source_request_id AS sourceRequestId, current_event_key AS eventKey,
                    current_order_ms AS orderMs
             FROM factory_source_threads
             WHERE project_id = ${projectId} AND thread_key = ${event.threadKey}`;
          const incoming = { orderMs: event.sourceOrderMs, eventKey: event.eventKey };

          let outcome: SourceEventOutcome;
          let sourceRequestId: string | null = thread?.sourceRequestId ?? null;
          let scope: Ordered = incoming;
          let earlier: ReadonlyArray<Ordered> = [];
          if (sender._tag === "Refused") {
            outcome = "refused";
          } else if (thread) {
            if (event.kind === "comment") outcome = "attached";
            else outcome = isNewer(incoming, thread) ? "applied" : "stale";
          } else if (event.opensThread) {
            outcome = "opened_thread";
            sourceRequestId = sourceRequestIdFor(projectId, event.threadKey);
            // Issue events that arrived before an older opening still decide the scope.
            earlier = yield* sql<Ordered>`SELECT source_order_ms AS orderMs, event_key AS eventKey
              FROM factory_source_events
              WHERE project_id = ${projectId} AND thread_key = ${event.threadKey}
                AND outcome = 'no_thread' AND kind <> 'comment'`;
            scope = earlier.reduce<Ordered>(
              (best, row) => (isNewer(row, best) ? row : best),
              incoming,
            );
          } else {
            outcome = event.kind === "comment" ? "held" : "no_thread";
          }

          const snapshotJson = yield* encodeSnapshot(event.snapshot);
          const refusal = sender._tag === "Refused" ? sender : null;
          yield* sql`INSERT INTO factory_source_events (project_id, event_key, source, thread_key,
              kind, sender_provider, sender_external_id, sender_handle, sender_actor_id,
              refusal_code, refusal_message, source_url, source_order_ms,
              snapshot_json, snapshot_sha256, outcome, source_request_id, received_at_ms)
            VALUES (${projectId}, ${event.eventKey}, ${event.source}, ${event.threadKey}, ${event.kind},
              ${event.sender.provider}, ${event.sender.externalId}, ${event.sender.handle},
              ${sender._tag === "Member" ? sender.actorId : null},
              ${refusal?.code ?? null}, ${refusal?.message ?? null},
              ${event.sourceUrl}, ${event.sourceOrderMs}, ${snapshotJson}, ${sha256(snapshotJson)},
              ${outcome}, ${sourceRequestId}, ${receivedAtMs})`;

          if (outcome === "opened_thread" && sourceRequestId !== null) {
            // Held rows are comments, so they attach without becoming the thread's scope.
            yield* sql`INSERT INTO factory_source_threads (project_id, thread_key, source,
                source_request_id, current_event_key, current_order_ms, created_at_ms, updated_at_ms)
              VALUES (${projectId}, ${event.threadKey}, ${event.source}, ${sourceRequestId},
                ${scope.eventKey}, ${scope.orderMs}, ${receivedAtMs}, ${receivedAtMs})`;
            for (const row of earlier) {
              yield* sql`UPDATE factory_source_events
                SET outcome = ${row.eventKey === scope.eventKey ? "applied" : "stale"},
                    source_request_id = ${sourceRequestId}
                WHERE project_id = ${projectId} AND event_key = ${row.eventKey}`;
            }
            yield* sql`UPDATE factory_source_events
              SET outcome = 'attached', source_request_id = ${sourceRequestId}
              WHERE project_id = ${projectId} AND thread_key = ${event.threadKey}
                AND outcome = 'held'`;
          } else if (outcome === "applied") {
            yield* sql`UPDATE factory_source_threads
              SET current_event_key = ${event.eventKey}, current_order_ms = ${event.sourceOrderMs},
                  updated_at_ms = ${receivedAtMs}
              WHERE project_id = ${projectId} AND thread_key = ${event.threadKey}`;
          }
          return { outcome, sourceRequestId, refusal: refusal?.message ?? null, replayed: false };
        }),
      )
      .pipe(Effect.mapError(storeError));
  });

  const getThread: SourceIntakeStore["Service"]["getThread"] = Effect.fn(
    "SourceIntakeStore.getThread",
  )(function* (projectId, threadKey) {
    const [row] = yield* sql<{
      readonly sourceRequestId: string;
      readonly currentEventKey: string;
      readonly snapshotJson: string;
      readonly sourceUrl: string | null;
      readonly currentSenderActorId: string;
      readonly openedByActorId: string;
      readonly openingEventKey: string;
      readonly openingSnapshotJson: string;
      readonly openingSourceUrl: string | null;
    }>`SELECT t.source_request_id AS sourceRequestId, t.current_event_key AS currentEventKey,
              e.snapshot_json AS snapshotJson, e.source_url AS sourceUrl,
              e.sender_actor_id AS currentSenderActorId, o.sender_actor_id AS openedByActorId,
              o.event_key AS openingEventKey, o.snapshot_json AS openingSnapshotJson,
              o.source_url AS openingSourceUrl
       FROM factory_source_threads t
       JOIN factory_source_events e
         ON e.project_id = t.project_id AND e.event_key = t.current_event_key
       JOIN factory_source_events o
         ON o.project_id = t.project_id AND o.thread_key = t.thread_key
        AND o.outcome = 'opened_thread'
       WHERE t.project_id = ${projectId} AND t.thread_key = ${threadKey}`;
    if (!row) return null;
    return {
      threadKey,
      sourceRequestId: row.sourceRequestId,
      currentEventKey: row.currentEventKey,
      snapshot: yield* decodeSnapshot(row.snapshotJson),
      sourceUrl: row.sourceUrl,
      currentSenderActorId: row.currentSenderActorId,
      openedByActorId: row.openedByActorId,
      opening: {
        eventKey: row.openingEventKey,
        snapshot: yield* decodeSnapshot(row.openingSnapshotJson),
        sourceUrl: row.openingSourceUrl,
      },
    };
  }, Effect.mapError(storeError));

  const listEvents: SourceIntakeStore["Service"]["listEvents"] = Effect.fn(
    "SourceIntakeStore.listEvents",
  )(function* (projectId, threadKey) {
    const rows = yield* sql<{
      readonly eventKey: string;
      readonly kind: SourceEventKind;
      readonly provider: SourceSender["provider"];
      readonly externalId: string;
      readonly handle: string | null;
      readonly sourceOrderMs: number;
      readonly snapshotJson: string;
      readonly outcome: SourceEventOutcome;
    }>`SELECT event_key AS eventKey, kind, sender_provider AS provider,
              sender_external_id AS externalId, sender_handle AS handle,
              source_order_ms AS sourceOrderMs, snapshot_json AS snapshotJson, outcome
       FROM factory_source_events WHERE project_id = ${projectId} AND thread_key = ${threadKey}
       ORDER BY source_order_ms, event_key`.pipe(Effect.mapError(storeError));
    return yield* Effect.forEach(rows, (row) =>
      decodeSnapshot(row.snapshotJson).pipe(
        Effect.mapError(storeError),
        Effect.map((snapshot) => ({
          eventKey: row.eventKey,
          kind: row.kind,
          sender: { provider: row.provider, externalId: row.externalId, handle: row.handle },
          sourceOrderMs: row.sourceOrderMs,
          snapshot,
          outcome: row.outcome,
        })),
      ),
    );
  });

  return SourceIntakeStore.of({ recordEvent, getThread, listEvents });
});

export const layer: Layer.Layer<SourceIntakeStore, never, SqlClient.SqlClient> = Layer.effect(
  SourceIntakeStore,
  make,
);
