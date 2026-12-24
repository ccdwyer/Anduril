/**
 * § 7 (Fable 18:51 UTC): ties a publish call to the turn that issued it, so its fence is that
 * turn's and a late call from an ended turn is stale. Claude names its tool item in `params._meta`
 * (`claudecode/toolUseId`), Codex in `callId`; without one the server matches the running item.
 * A call id is not a credential: the item it names passes the same checks as a match.
 */
import type { SteeringUnboundCause } from "@t3tools/contracts/factorySteering";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

/** The names the stock Claude and Codex adapters give Anduril's server's fixture tool. */
const TOOL_NAMES = new Set([
  "mcp__t3-code__factory_fixture_publish",
  "t3-code.factory_fixture_publish",
]);
const isThisTool = (toolName: unknown) => typeof toolName === "string" && TOOL_NAMES.has(toolName);

/** Longer than any id either harness sends; a longer value is not read as one. */
const MAX_CALL_ID = 256;
const callIdValue = (value: unknown) =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_CALL_ID ? value : null;

/**
 * The call id from a request's `_meta`, and nothing else from it: the rest can carry workspace
 * paths and commit hashes (D5), so it is never logged or stored.
 */
export const callIdOf = (meta: unknown): string | null => {
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return null;
  const record = meta as Readonly<Record<string, unknown>>;
  return callIdValue(record["claudecode/toolUseId"]) ?? callIdValue(record["callId"]);
};

const Arguments = Schema.Struct({ title: Schema.String, body: Schema.String });
const decodeArguments = Schema.decodeUnknownOption(Schema.fromJsonString(Arguments));

export interface Bound {
  readonly _tag: "Bound";
  readonly attemptId: string;
  readonly turnEpoch: number;
  readonly leaseFence: number;
  readonly emitterId: string | null;
  readonly emitterEpoch: number | null;
}
export type Binding = Bound | { readonly _tag: "Unbound"; readonly cause: SteeringUnboundCause };

interface ItemRow {
  readonly turn_item_id: string;
  readonly provider_turn_id: string | null;
  readonly status: string;
  readonly ordinal: number;
  readonly tool_name: unknown;
  readonly input_json: string | null;
  readonly claimed: number;
}

interface TurnRow {
  readonly attempt_id: string;
  readonly turn_epoch: number;
  readonly lease_fence: number;
  readonly emitter_id: string | null;
  readonly epoch: number | null;
}

/** A pass that found nothing to decide yet waits; at the bound it gives `cause`. */
type Pass = Binding | { readonly _tag: "Wait"; readonly cause: SteeringUnboundCause };

const POLL = Duration.millis(25);

export const makeBind = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const itemColumns = sql`
    i.turn_item_id, i.provider_turn_id, i.status, i.ordinal,
    json_extract(i.payload_json, '$.toolName') AS tool_name,
    i.payload_json -> '$.input' AS input_json,
    EXISTS (
      SELECT 1 FROM factory_steering_publish_calls c WHERE c.turn_item_id = i.turn_item_id
    ) AS claimed
  `;

  /** The item a call id names on the thread, whatever it is. */
  const namedItems = (threadId: string, callId: string) => sql<ItemRow>`
    SELECT ${itemColumns}
    FROM orchestration_v2_projection_turn_items i
    WHERE i.thread_id = ${threadId} AND i.type = 'dynamic_tool'
      AND json_extract(i.payload_json, '$.nativeItemRef.nativeId') = ${callId}
  `;

  /** Tool items on the thread carrying these arguments, running or not, earliest first. */
  const itemsWith = (threadId: string, title: string, body: string, running: boolean) =>
    sql<ItemRow>`
      SELECT ${itemColumns}
      FROM orchestration_v2_projection_turn_items i
      WHERE i.thread_id = ${threadId} AND i.type = 'dynamic_tool'
        AND ${running ? sql`i.status = 'running'` : sql`i.status <> 'running'`}
        AND json_extract(i.payload_json, '$.input.title') = ${title}
        AND json_extract(i.payload_json, '$.input.body') = ${body}
      ORDER BY i.ordinal
    `;

  /** The attempt and epoch the ingestor recorded for the item's turn, in the thread's step. */
  const turnOf = (place: { readonly requestId: string; readonly stepId: string }, turn: string) =>
    sql<TurnRow>`
      SELECT t.attempt_id, t.turn_epoch, a.lease_fence, a.emitter_id, e.epoch
      FROM factory_turns t
      JOIN factory_attempts a ON a.attempt_id = t.attempt_id
      LEFT JOIN factory_emitters e ON e.emitter_id = a.emitter_id
      WHERE t.native_turn_ref = ${turn} AND a.request_id = ${place.requestId}
        AND a.step_id = ${place.stepId}
      ORDER BY a.lease_fence DESC LIMIT 1
    `.pipe(Effect.map(([row]) => row));

  return Effect.fn("PublishCallBinding.bind")(function* (input: {
    readonly threadId: string;
    readonly requestId: string;
    readonly stepId: string;
    readonly title: string;
    readonly body: string;
    readonly publicationHash: string;
    readonly callId: string | null;
    readonly harness: string;
    readonly bound: Duration.Duration;
  }) {
    const sameArguments = (row: ItemRow) =>
      isThisTool(row.tool_name) &&
      Option.match(decodeArguments(row.input_json ?? ""), {
        onNone: () => false,
        onSome: (args) => args.title === input.title && args.body === input.body,
      });

    /** One claim per item: false when another call holds it already. */
    const claim = Effect.fn("PublishCallBinding.claim")(function* (item: ItemRow, turn: TurnRow) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const inserted = yield* sql`
          INSERT INTO factory_steering_publish_calls (
            turn_item_id, thread_id, attempt_id, turn_epoch, publication_hash, bound_by, harness,
            bound_at
          ) VALUES (
            ${item.turn_item_id}, ${input.threadId}, ${turn.attempt_id}, ${turn.turn_epoch},
            ${input.publicationHash}, ${input.callId === null ? "match" : "call_id"},
            ${input.harness}, ${now}
          )
          ON CONFLICT (turn_item_id) DO NOTHING
          RETURNING turn_item_id
        `;
      return inserted.length > 0;
    });

    const bound = (turn: TurnRow): Bound => ({
      _tag: "Bound",
      attemptId: turn.attempt_id,
      turnEpoch: turn.turn_epoch,
      leaseFence: turn.lease_fence,
      emitterId: turn.emitter_id,
      emitterEpoch: turn.epoch,
    });

    /** The named item, checked as a match would be. */
    const byCallId = Effect.fn("PublishCallBinding.byCallId")(function* (callId: string) {
      const rows = yield* namedItems(input.threadId, callId);
      const [item] = rows;
      if (item === undefined) return { _tag: "Wait", cause: "no_item_within_bound" } as const;
      if (rows.length > 1) return { _tag: "Unbound", cause: "ambiguous" } as const;
      if (!sameArguments(item)) {
        return { _tag: "Unbound", cause: "item_mismatch" } as const;
      }
      if (item.status !== "running") return { _tag: "Unbound", cause: "item_not_running" } as const;
      const turn =
        item.provider_turn_id === null ? undefined : yield* turnOf(input, item.provider_turn_id);
      // The ingestor may not have recorded the turn yet.
      if (turn === undefined) return { _tag: "Wait", cause: "no_item_within_bound" } as const;
      return (yield* claim(item, turn))
        ? bound(turn)
        : ({ _tag: "Unbound", cause: "item_mismatch" } as const);
    });

    /**
     * The running items on the thread that are this tool with these arguments, unclaimed. All in
     * one provider turn: the earliest, once the ingestor has recorded that turn. In more than one,
     * recorded or not, the factory cannot tell which one this call is.
     */
    const byMatch = Effect.fn("PublishCallBinding.byMatch")(function* () {
      const running = (yield* itemsWith(input.threadId, input.title, input.body, true)).filter(
        (row) => row.claimed === 0 && sameArguments(row),
      );
      if (new Set(running.map((row) => row.provider_turn_id)).size > 1) {
        return { _tag: "Unbound", cause: "ambiguous" } as const;
      }
      const [first] = running;
      if (first !== undefined) {
        const turn =
          first.provider_turn_id === null
            ? undefined
            : yield* turnOf(input, first.provider_turn_id);
        // Its turn not recorded yet, or the item lost to another call claiming it: look again.
        return turn !== undefined && (yield* claim(first, turn))
          ? bound(turn)
          : ({ _tag: "Wait", cause: "no_item_within_bound" } as const);
      }
      // Only a finished item carries these arguments: most likely this call's, ended meanwhile.
      const ended = (yield* itemsWith(input.threadId, input.title, input.body, false)).some(
        (row) => row.claimed === 0 && sameArguments(row),
      );
      return { _tag: "Wait", cause: ended ? "item_not_running" : "no_item_within_bound" } as const;
    });

    const deadline = (yield* DateTime.now).epochMilliseconds + Duration.toMillis(input.bound);
    while (true) {
      const atBound = (yield* DateTime.now).epochMilliseconds >= deadline;
      // Read, checked and claimed in one transaction, so the item cannot change in between.
      const onePass: Effect.Effect<Pass, SqlError.SqlError> =
        input.callId === null ? byMatch() : byCallId(input.callId);
      const pass = yield* sql.withTransaction(onePass);
      if (pass._tag !== "Wait") return pass;
      if (atBound) return { _tag: "Unbound", cause: pass.cause } satisfies Binding;
      yield* Effect.sleep(POLL);
    }
  });
});
