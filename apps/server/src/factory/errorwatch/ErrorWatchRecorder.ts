// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 of the verified body keys events the vendor sends without an id.
import * as NodeCrypto from "node:crypto";

import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { readErrorWatchDelivery } from "./ErrorWatchEvents.ts";

export class ErrorWatchError extends Schema.TaggedError<ErrorWatchError>()("ErrorWatchError", {
  message: Schema.String,
  /** Absent for store faults. */
  reason: Schema.optional(Schema.Literals(["not_permitted", "not_found", "invalid_state"])),
}) {}

/** A delivery whose signature the webhook entrance has already verified. */
export interface ErrorWatchDeliveryInput {
  readonly projectId: ProjectId;
  readonly pluginName: string;
  readonly rawBody: Uint8Array;
  readonly receivedAtMs: number;
}

export interface ErrorWatchDeliveryResult {
  readonly recorded: number;
  readonly duplicates: number;
  /** (incident, release) pairs seen for the first time; each needs blame once. */
  readonly newLinks: number;
  /** Resolution notices that closed an open error. */
  readonly resolved: number;
  /** New events that reopened a resolved error. */
  readonly recurrences: number;
}

/**
 * Records each error event once, keyed durably, in one transaction per delivery. A failure
 * records nothing, so the entrance can refuse the delivery and the vendor's redelivery loses no event.
 */
export class ErrorWatchRecorder extends Context.Service<
  ErrorWatchRecorder,
  {
    readonly observeDelivery: (
      input: ErrorWatchDeliveryInput,
    ) => Effect.Effect<ErrorWatchDeliveryResult, ErrorWatchError>;
  }
>()("t3/factory/errorwatch/ErrorWatchRecorder") {}

/**
 * An undated event is stored at its delivery time, so `observed_at_ms = received_at_ms` marks it
 * exactly. A dated event whose vendor time is that very millisecond is stored as received 1 ms
 * later, so it is never taken for undated.
 */
const storedReceivedAt = (
  event: { readonly dated: boolean; readonly observedAtMs: number },
  receivedAtMs: number,
) => (event.dated && event.observedAtMs === receivedAtMs ? receivedAtMs + 1 : receivedAtMs);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  /**
   * Derives an incident's state from its stored timeline, so delivery order never matters. A
   * resolve counts only once some event is stored at or before it (an undated event is stored at
   * its delivery time, which is never early). It closes the error unless a dated event follows it;
   * each counted resolve with a dated event after it, before the next resolve, is one recurrence.
   */
  const settle = Effect.fn("ErrorWatchRecorder.settle")(function* (
    projectId: ProjectId,
    source: string,
    incidentKey: string,
    nowMs: number,
  ) {
    const [current] = yield* sql<{
      status: string;
      resolved_at_ms: number | null;
      recurrence_count: number;
    }>`
      SELECT status, resolved_at_ms, recurrence_count FROM factory_error_watch_incidents
      WHERE project_id = ${projectId} AND source = ${source} AND incident_key = ${incidentKey}
    `;
    // A resolve for an error never seen here waits for its first event.
    if (current === undefined) return { resolved: 0, recurrences: 0 };
    const [span] = yield* sql<{ first_at: number | null; last_dated_at: number | null }>`
      SELECT MIN(observed_at_ms) AS first_at,
        MAX(CASE WHEN observed_at_ms <> received_at_ms THEN observed_at_ms END) AS last_dated_at
      FROM factory_error_watch_events
      WHERE project_id = ${projectId} AND source = ${source} AND incident_key = ${incidentKey}
        AND event_key NOT LIKE 'resolution:%'
    `;
    const firstAt = span?.first_at ?? null;
    const lastDatedAt = span?.last_dated_at ?? null;
    const notices = yield* sql<{ at: number; event_key: string }>`
      SELECT observed_at_ms AS at, event_key FROM factory_error_watch_events
      WHERE project_id = ${projectId} AND source = ${source} AND incident_key = ${incidentKey}
        AND event_key LIKE 'resolution:%'
      ORDER BY observed_at_ms, event_key
    `;
    const counted = firstAt === null ? [] : notices.filter((notice) => notice.at >= firstAt);
    const times = [...new Set(counted.map((notice) => notice.at))];
    let recurrenceCount = 0;
    let lastRecurredAt: number | null = null;
    for (const [index, at] of times.entries()) {
      const until = times[index + 1] ?? Number.MAX_SAFE_INTEGER;
      const [after] = yield* sql<{ at: number | null }>`
        SELECT MIN(observed_at_ms) AS at FROM factory_error_watch_events
        WHERE project_id = ${projectId} AND source = ${source} AND incident_key = ${incidentKey}
          AND event_key NOT LIKE 'resolution:%' AND observed_at_ms <> received_at_ms
          AND observed_at_ms > ${at} AND observed_at_ms <= ${until}
      `;
      if (after?.at != null) {
        recurrenceCount += 1;
        lastRecurredAt = after.at;
      }
    }
    const latest = counted.at(-1);
    const closed = latest !== undefined && (lastDatedAt === null || latest.at >= lastDatedAt);
    yield* sql`
      UPDATE factory_error_watch_incidents SET
        status = ${closed ? "resolved" : "open"}, resolved_at_ms = ${latest?.at ?? null},
        resolved_event_key = ${latest?.event_key ?? null}, recurrence_count = ${recurrenceCount},
        last_recurred_at_ms = ${lastRecurredAt}, updated_at_ms = ${nowMs}
      WHERE project_id = ${projectId} AND source = ${source} AND incident_key = ${incidentKey}
    `;
    const newlyClosed =
      closed && (current.status !== "resolved" || current.resolved_at_ms !== latest.at);
    return {
      resolved: newlyClosed ? 1 : 0,
      recurrences: Math.max(0, recurrenceCount - current.recurrence_count),
    };
  });

  const observeDelivery = Effect.fn("ErrorWatchRecorder.observeDelivery")(function* (
    input: ErrorWatchDeliveryInput,
  ) {
    const { observations, resolutions } = readErrorWatchDelivery({
      pluginName: input.pluginName,
      rawBody: input.rawBody,
      payloadSha256: NodeCrypto.createHash("sha256").update(input.rawBody).digest("hex"),
      receivedAtMs: input.receivedAtMs,
    });
    if (observations.length === 0 && resolutions.length === 0) {
      return { recorded: 0, duplicates: 0, newLinks: 0, resolved: 0, recurrences: 0 };
    }
    const nowMs = yield* Clock.currentTimeMillis;

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          let recorded = 0;
          let duplicates = 0;
          let newLinks = 0;
          let resolved = 0;
          let recurrences = 0;
          const touched = new Map<
            string,
            { readonly source: string; readonly incidentKey: string }
          >();
          for (const event of observations) {
            const inserted = yield* sql<{ event_key: string }>`
              INSERT INTO factory_error_watch_events (
                project_id, source, event_key, incident_key, release, environment, frames_json,
                observed_at_ms, received_at_ms
              ) VALUES (
                ${input.projectId}, ${event.source}, ${event.eventKey}, ${event.incidentKey},
                ${event.release}, ${event.environment}, ${event.framesJson},
                ${event.observedAtMs}, ${storedReceivedAt(event, input.receivedAtMs)}
              )
              ON CONFLICT DO NOTHING
              RETURNING event_key
            `;
            if (inserted.length === 0) {
              duplicates += 1;
              continue;
            }
            recorded += 1;
            yield* sql`
              INSERT INTO factory_error_watch_incidents (
                project_id, source, incident_key, status, updated_at_ms
              ) VALUES (${input.projectId}, ${event.source}, ${event.incidentKey}, 'open', ${nowMs})
              ON CONFLICT DO NOTHING
            `;
            touched.set(`${event.source}\u0000${event.incidentKey}`, event);
            if (event.release === null) continue;
            const [link] = yield* sql<{ event_count: number }>`
              INSERT INTO factory_error_watch_links (
                project_id, source, incident_key, release, first_event_key, event_count,
                first_seen_at_ms, last_seen_at_ms, created_at_ms, updated_at_ms
              ) VALUES (
                ${input.projectId}, ${event.source}, ${event.incidentKey}, ${event.release},
                ${event.eventKey}, 1, ${event.observedAtMs}, ${event.observedAtMs}, ${nowMs}, ${nowMs}
              )
              ON CONFLICT (project_id, source, incident_key, release) DO UPDATE SET
                event_count = event_count + 1,
                first_seen_at_ms = min(first_seen_at_ms, excluded.first_seen_at_ms),
                last_seen_at_ms = max(last_seen_at_ms, excluded.last_seen_at_ms),
                updated_at_ms = excluded.updated_at_ms
              RETURNING event_count
            `;
            if (link?.event_count === 1) newLinks += 1;
          }
          for (const notice of resolutions) {
            // The notice keeps its own durable row, so replaying an old one never closes the error again.
            const fresh = yield* sql<{ event_key: string }>`
              INSERT INTO factory_error_watch_events (
                project_id, source, event_key, incident_key, release, environment, frames_json,
                observed_at_ms, received_at_ms
              ) VALUES (
                ${input.projectId}, ${notice.source}, ${notice.noticeKey}, ${notice.incidentKey},
                NULL, NULL, '[]', ${notice.resolvedAtMs}, ${input.receivedAtMs}
              )
              ON CONFLICT DO NOTHING
              RETURNING event_key
            `;
            if (fresh.length > 0)
              touched.set(`${notice.source}\u0000${notice.incidentKey}`, notice);
          }
          for (const incident of touched.values()) {
            const change = yield* settle(
              input.projectId,
              incident.source,
              incident.incidentKey,
              nowMs,
            );
            resolved += change.resolved;
            recurrences += change.recurrences;
          }
          return { recorded, duplicates, newLinks, resolved, recurrences };
        }),
      )
      .pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Error watch could not record a delivery; it will be refused", {
            projectId: input.projectId,
            pluginName: input.pluginName,
            reason: cause.message,
          }),
        ),
        Effect.mapError(
          () => new ErrorWatchError({ message: "Error watch could not record the delivery." }),
        ),
      );
  });

  return ErrorWatchRecorder.of({ observeDelivery });
});

export const layer: Layer.Layer<ErrorWatchRecorder, never, SqlClient.SqlClient> = Layer.effect(
  ErrorWatchRecorder,
  make,
);
