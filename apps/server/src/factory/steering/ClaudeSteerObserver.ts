import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ClaudeAdapterSupport from "../../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import {
  deliveredSteerOf,
  followUpRevisionOf,
  providerSteerText,
  revisionFollowUpBody,
  steerHeader,
} from "./SteeringDeliveredText.ts";
import type { SteeringLateReason } from "./SteeringRouting.ts";
import { makeObserve, layerReceipts, type SteerObservation } from "./SteeringSignals.ts";

/**
 * Fable Q8 (17:46, 17:48, 17:50 and 18:08 UTC). Claude counts a factory steer delivered only when
 * the SDK echoes its prompt uuid no later than the native turn's result. This observer wraps the
 * stock query runner; ClaudeAdapter is unchanged. Its one action is refusing an offer while no
 * native turn is open. It never re-sends: a steer the turn ended before is Blocked, then followed.
 */

/** Which query owns a thread's proof, so a replaced query's end cannot clear its successor's. */
interface SessionProof {
  readonly owner: object;
  readonly proven: boolean;
}

/** Per thread: whether its live query has echoed a prompt it sends anyway (never a probe). */
export class ClaudeSteerSessions extends Context.Service<
  ClaudeSteerSessions,
  { readonly proven: Ref.Ref<ReadonlyMap<string, SessionProof>> }
>()("t3/factory/steering/ClaudeSteerObserver/ClaudeSteerSessions") {}

/** One state for the runner and routing: layers memoize by reference. */
export const layerSessions = Layer.effect(
  ClaudeSteerSessions,
  Effect.map(Ref.make<ReadonlyMap<string, SessionProof>>(new Map()), (proven) => ({ proven })),
);

/** Whether routing may hand this thread's Claude session a factory steer. */
export const sameTurnProven = Effect.fn("ClaudeSteerObserver.sameTurnProven")(function* (
  threadId: string,
) {
  const sessions = yield* ClaudeSteerSessions;
  return (yield* Ref.get(sessions.proven)).get(threadId)?.proven === true;
});

/** The message's text blocks, each read on its own (Fable, 19:32 UTC). */
const textBlocksOf = (message: SDKUserMessage): ReadonlyArray<string> => {
  const content: unknown = message.message.content;
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block: unknown) => {
    const text: unknown =
      typeof block === "object" && block !== null ? Reflect.get(block, "text") : undefined;
    return typeof text === "string" ? [text] : [];
  });
};

/** The prompt uuids a frame echoes: as the adapter reads them, plus a lifecycle start. */
const echoesOf = (message: SDKMessage): ReadonlyArray<string> => {
  const many: unknown = Reflect.get(message, "user_message_uuids");
  const one: unknown = Reflect.get(message, "user_message_uuid");
  const echoed = Array.isArray(many)
    ? many.filter((uuid): uuid is string => typeof uuid === "string")
    : typeof one === "string"
      ? [one]
      : [];
  const lifecycle = lifecycleOf(message);
  return lifecycle?.state === "started" ? [...echoed, lifecycle.uuid] : echoed;
};

const lifecycleOf = (message: SDKMessage) => {
  const type: unknown = Reflect.get(message, "type");
  if (type !== "command_lifecycle") return null;
  const uuid: unknown = Reflect.get(message, "command_uuid");
  const state: unknown = Reflect.get(message, "state");
  return typeof uuid === "string" && typeof state === "string" ? { uuid, state } : null;
};

/** A root frame of a running native turn, as the adapter judges one. */
const isRootFrame = (message: SDKMessage): boolean =>
  (message.type === "system" && Reflect.get(message, "subtype") === "init") ||
  ((message.type === "user" || message.type === "assistant" || message.type === "stream_event") &&
    Reflect.get(message, "parent_tool_use_id") == null);

const originKindOf = (message: SDKMessage): unknown => {
  const origin: unknown = Reflect.get(message, "origin");
  return typeof origin === "object" && origin !== null ? Reflect.get(origin, "kind") : undefined;
};

/** A session-task result that ends no turn (the adapter's rule). */
const endsNoTurn = (message: SDKMessage): boolean =>
  message.type !== "result" ||
  (originKindOf(message) === "task-notification" &&
    message.subtype === "success" &&
    !message.is_error &&
    message.num_turns === 0);

/** The adapter's rule: in a steered turn that was not interrupted, this result is a segment. */
const isSteeringAbort = (message: SDKMessage): boolean => {
  const reason: unknown = Reflect.get(message, "terminal_reason");
  return reason === "aborted_streaming" || reason === "aborted_tools";
};

/** A Send's text, from its stored JSON as routing reads it (Sol H2). */
const decodeSendContent = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ content: Schema.String })),
);

const refusedOffer = new ClaudeAdapterSupport.ClaudeAgentSdkQueryRunnerError({
  method: "offer",
  cause: "No native Claude turn is open to take this factory correction.",
});

interface Tie {
  readonly prompt_uuid: string;
  readonly command_id: string;
  readonly delivery_id: string;
  readonly provider_turn_id: string;
  readonly state: string;
}

export const makeObserver = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const sessions = yield* ClaudeSteerSessions;
  const observe = yield* makeObserve;

  const report = (tie: Tie, observation: { kind: "receipt" } | { reason: SteeringLateReason }) =>
    observe({
      providerTurnId: tie.provider_turn_id,
      commandId: CommandId.make(tie.command_id),
      deliveryId: tie.delivery_id,
      ...("kind" in observation
        ? { kind: "receipt", level: "accepted" }
        : { kind: "late", reason: observation.reason }),
    } satisfies SteerObservation);

  /** The factory hand-off a command names, if it is in flight to this thread and untied. */
  const inFlight = Effect.fn("ClaudeSteerObserver.inFlight")(function* (
    threadId: string,
    commandId: CommandId,
  ) {
    const [row] = yield* sql<{
      readonly delivery_id: string;
      readonly provider_turn_id: string;
      readonly payload_json: string;
      readonly header_revision: number | null;
    }>`
        SELECT c.delivery_id, t.native_turn_ref AS provider_turn_id, c.payload_json,
               d.intent_revision AS header_revision
        FROM factory_steering_commands c
        LEFT JOIN factory_steering_delivery_revisions d ON d.delivery_id = c.delivery_id
        JOIN factory_attempts a ON a.attempt_id = c.target_attempt_id
        JOIN factory_turns t
          ON t.attempt_id = c.target_attempt_id AND t.turn_epoch = c.delivery_turn_epoch
        WHERE c.command_id = ${commandId} AND c.delivered_at IS NULL
          AND c.delivery_state IN ('routed', 'waiting_on_tool')
          AND a.step_id = ${`step:${threadId}`}
          AND NOT EXISTS (
            SELECT 1 FROM factory_steering_claude_ties k
            WHERE k.command_id = c.command_id AND k.delivery_id = c.delivery_id
          )
      `;
    // Q4 4b (Sol K1): a header that delivers a revision must be the one the server wrote.
    const materialHeader = (revision: number) =>
      steerHeader(commandId, { kind: "material", revision });
    if (row !== undefined) {
      return {
        commandId,
        delivery_id: row.delivery_id,
        provider_turn_id: row.provider_turn_id,
        content: Option.getOrNull(
          Option.map(decodeSendContent(row.payload_json), (s) => s.content),
        ),
        header: row.header_revision === null ? null : materialHeader(row.header_revision),
      };
    }
    // Q4 4b & Sol R1 B1: the command's revision follow-up, sent into the turn its original
    // hand-off reached. Revalidate the bound original delivery before recognizing #r<rev>.
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const [followUp] = yield* sql<{
      readonly delivery_id: string;
      readonly provider_turn_id: string;
      readonly intent_revision: number;
    }>`
        SELECT f.delivery_id, t.native_turn_ref AS provider_turn_id, f.intent_revision
        FROM factory_steering_revision_followups f
        JOIN factory_steering_commands c ON c.command_id = f.command_id
        JOIN factory_attempts a ON a.attempt_id = f.attempt_id
        JOIN factory_turns t ON t.attempt_id = f.attempt_id AND t.turn_epoch = f.turn_epoch
        WHERE f.command_id = ${commandId} AND f.state = 'sent'
          AND a.step_id = ${`step:${threadId}`}
          AND a.active = 1
          AND (a.turn_epoch IS NULL OR (a.turn_open = 1 AND a.turn_epoch = f.turn_epoch))
          AND c.target_attempt_id = f.attempt_id
          AND c.delivery_turn_epoch = f.turn_epoch
          AND (f.source_delivery_id IS NULL OR c.delivery_id = f.source_delivery_id)
          AND NOT EXISTS (
            SELECT 1 FROM factory_steering_turn_ends te
            WHERE te.attempt_id = f.attempt_id AND te.turn_epoch = f.turn_epoch
          )
          AND (
            c.delivered_at IS NOT NULL
            OR (
              c.delivery_state = 'waiting_on_tool'
              AND c.delivery_id IS NOT NULL
              AND c.continued_from_epoch IS NULL
              AND c.withdrawn_at IS NULL
              AND (c.wait_deadline_ms IS NULL OR c.wait_deadline_ms > ${nowMs})
              AND c.command_id NOT IN (SELECT command_id FROM factory_steering_stop_in_flight)
              AND NOT EXISTS (
                SELECT 1 FROM factory_steering_stop_holds h
                WHERE h.request_id = c.request_id AND h.step_id = c.step_id
                  AND h.state <> 'released'
              )
              AND NOT EXISTS (
                SELECT 1 FROM factory_steering_commands rs WHERE rs.resend_of = c.command_id
              )
              AND EXISTS (
                SELECT 1 FROM factory_steering_claude_ties orig
                WHERE orig.command_id = c.command_id
                  AND orig.delivery_id = COALESCE(f.source_delivery_id, c.delivery_id)
                  AND orig.provider_turn_id = t.native_turn_ref
                  AND orig.state IN ('offered', 'received')
              )
            )
          )
          AND NOT EXISTS (
            SELECT 1 FROM factory_steering_claude_ties k
            WHERE k.command_id = f.command_id AND k.delivery_id = f.delivery_id
          )
      `;
    if (followUp === undefined) return null;
    return {
      commandId,
      delivery_id: followUp.delivery_id,
      provider_turn_id: followUp.provider_turn_id,
      content: revisionFollowUpBody(followUp.intent_revision),
      header: materialHeader(followUp.intent_revision),
    };
  });

  const wrap = (
    threadId: string,
    owner: object,
    session: ClaudeAdapterSupport.ClaudeAgentSdkQuerySession,
  ): ClaudeAdapterSupport.ClaudeAgentSdkQuerySession => {
    // Moves a tie on only from the state it expects, so each finding is reported once.
    const advance = (uuid: string, from: ReadonlyArray<string>, to: string) =>
      sql<Tie>`
      UPDATE factory_steering_claude_ties SET state = ${to}
      WHERE thread_id = ${threadId} AND prompt_uuid = ${uuid} AND state IN ${sql.in(from)}
      RETURNING prompt_uuid, command_id, delivery_id, provider_turn_id, state
    `.pipe(Effect.map(([tie]) => tie));

    const readOfferedTie = (uuid: string) =>
      sql<Tie>`
      SELECT prompt_uuid, command_id, delivery_id, provider_turn_id, state
      FROM factory_steering_claude_ties
      WHERE thread_id = ${threadId} AND prompt_uuid = ${uuid} AND state = 'offered'
    `.pipe(Effect.map(([tie]) => tie));

    /** Moves this query's ties on, all at once. */
    const advanceAll = (uuids: ReadonlySet<string>, from: ReadonlyArray<string>, to: string) =>
      uuids.size === 0
        ? Effect.succeed([] as ReadonlyArray<Tie>)
        : sql<Tie>`
          UPDATE factory_steering_claude_ties SET state = ${to}
          WHERE thread_id = ${threadId} AND prompt_uuid IN ${sql.in([...uuids])} AND state IN ${sql.in(from)}
          RETURNING prompt_uuid, command_id, delivery_id, provider_turn_id, state
        `;

    // Offers, frames and the session's end take turns, so no result lands between a turn check
    // and the tie it allows (Sol S2).
    const lock = Semaphore.makeUnsafe(1);
    const offered = new Set<string>();
    // Offered and not yet echoed or dropped.
    const waiting = new Set<string>();
    // Offered since the adapter last ended a turn: the turn's prompt and its steers (Sol S3).
    let current = new Set<string>();
    // The steers a held turn waits for; dropping the last of them, before one starts, ends it.
    const heldFor = new Set<string>();
    // Once a held steer starts, the adapter runs the turn on until that steer's result (Sol S1).
    let heldStarted = false;
    // Hand-offs refused here: a retry of one is refused too (Sol S8).
    const refused = new Set<string>();
    // This query's ties; a tie from another query is never received here (Sol S5).
    const tied = new Set<string>();
    let echoes = false;
    let turnOpen = false;
    // The adapter holds a turn whose result came while a prompt still waited; that prompt runs
    // as a later native turn, never the one the steer was bound to (Sol S1).
    let held = false;
    let steered = false;
    let interrupted = false;
    // The prompt that started this turn, and whether it has echoed. Until then a result may be
    // another turn's, as the adapter judges it; a steer's echo does not confirm the turn (Sol S3).
    let turnPrompt: string | null = null;
    let confirmed = false;

    const setProof = (proof: SessionProof | null) =>
      Ref.update(sessions.proven, (proven) => {
        if (proven.get(threadId)?.owner !== owner) return proven;
        const next = new Map(proven);
        if (proof === null) next.delete(threadId);
        else next.set(threadId, proof);
        return next;
      });

    const note = (uuid: string) => {
      offered.add(uuid);
      waiting.add(uuid);
      current.add(uuid);
      if (turnOpen) steered = true;
      else if (!held && turnPrompt === null) turnPrompt = uuid;
    };

    const observed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      lock
        .withPermits(1)(effect)
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("factory.steering.claude-observer-failed", { threadId, cause }),
          ),
        );

    // A persisted prompt can outlive its attempt. Check the original recipient at both
    // boundaries, in the same statement that claims the prompt or accepts its echo.
    const liveOriginal = (
      commandId: string,
      deliveryId: string,
      providerTurnId: string,
      phase: "offer" | "echo",
    ) => sql`
      SELECT c.command_id, c.delivery_id FROM factory_steering_commands c
      JOIN factory_attempts a ON a.attempt_id = c.target_attempt_id
      JOIN factory_turns t ON t.attempt_id = a.attempt_id AND t.turn_epoch = c.delivery_turn_epoch
      WHERE c.command_id = ${commandId} AND c.delivery_id = ${deliveryId}
        AND c.request_id = a.request_id AND c.step_id = a.step_id
        AND a.step_id = ${`step:${threadId}`} AND a.active = 1
        AND a.turn_open = 1 AND a.turn_epoch = t.turn_epoch
        AND t.native_turn_ref = ${providerTurnId}
        AND c.delivered_at IS NULL
        AND (${phase} = 'echo' OR c.delivery_state IN ('routed', 'waiting_on_tool'))
        AND NOT EXISTS (
          SELECT 1 FROM factory_steering_turn_ends te
          WHERE te.attempt_id = a.attempt_id AND te.turn_epoch = t.turn_epoch
        )
    `;

    const tie = Effect.fn("ClaudeSteerObserver.tie")(function* (
      uuid: string,
      handOff: {
        readonly commandId: CommandId;
        readonly delivery_id: string;
        readonly provider_turn_id: string;
      },
    ) {
      // Only a query that has itself echoed a prompt it sends anyway (Sol S9).
      if ((yield* Ref.get(sessions.proven)).get(threadId)?.owner !== owner)
        return "untied" as const;
      if (!turnOpen || held || !echoes) return "closed" as const;
      const nowUtc = yield* DateTime.now;
      const now = DateTime.formatIso(nowUtc);
      const nowMs = DateTime.toEpochMillis(nowUtc);
      // Only while that hand-off is still in flight: routing may have moved it since (Sol S7).
      // For a revision follow-up, revalidate the bound original delivery under the observer lock
      // so a drop, withdrawal, or attempt/turn change after the claim prevents #r<rev> reaching Claude (Sol R1 B1).
      const inserted = yield* sql`
        INSERT INTO factory_steering_claude_ties (
          prompt_uuid, thread_id, command_id, delivery_id, provider_turn_id, state, tied_at
        )
        SELECT ${uuid}, ${threadId}, h.command_id, h.delivery_id, ${handOff.provider_turn_id},
          'offered', ${now}
        FROM (
          ${liveOriginal(handOff.commandId, handOff.delivery_id, handOff.provider_turn_id, "offer")}
          UNION ALL
          SELECT f.command_id, f.delivery_id
          FROM factory_steering_revision_followups f
          JOIN factory_steering_commands c ON c.command_id = f.command_id
          JOIN factory_attempts a ON a.attempt_id = f.attempt_id
          JOIN factory_turns t ON t.attempt_id = f.attempt_id AND t.turn_epoch = f.turn_epoch
          WHERE f.command_id = ${handOff.commandId} AND f.delivery_id = ${handOff.delivery_id}
            AND f.state = 'sent'
            AND a.step_id = ${`step:${threadId}`}
            AND a.active = 1
            AND (a.turn_epoch IS NULL OR (a.turn_open = 1 AND a.turn_epoch = f.turn_epoch))
            AND t.native_turn_ref = ${handOff.provider_turn_id}
            AND c.target_attempt_id = f.attempt_id
            AND c.delivery_turn_epoch = f.turn_epoch
            AND (f.source_delivery_id IS NULL OR c.delivery_id = f.source_delivery_id)
            AND NOT EXISTS (
              SELECT 1 FROM factory_steering_turn_ends te
              WHERE te.attempt_id = f.attempt_id AND te.turn_epoch = f.turn_epoch
            )
            AND (
              c.delivered_at IS NOT NULL
              OR (
                c.delivery_state = 'waiting_on_tool'
                AND c.delivery_id IS NOT NULL
                AND c.continued_from_epoch IS NULL
                AND c.withdrawn_at IS NULL
                AND (c.wait_deadline_ms IS NULL OR c.wait_deadline_ms > ${nowMs})
                AND c.command_id NOT IN (SELECT command_id FROM factory_steering_stop_in_flight)
                AND NOT EXISTS (
                  SELECT 1 FROM factory_steering_stop_holds h
                  WHERE h.request_id = c.request_id AND h.step_id = c.step_id
                    AND h.state <> 'released'
                )
                AND NOT EXISTS (
                  SELECT 1 FROM factory_steering_commands rs WHERE rs.resend_of = c.command_id
                )
                AND EXISTS (
                  SELECT 1 FROM factory_steering_claude_ties orig
                  WHERE orig.command_id = c.command_id
                    AND orig.delivery_id = COALESCE(f.source_delivery_id, c.delivery_id)
                    AND orig.provider_turn_id = t.native_turn_ref
                    AND orig.state IN ('offered', 'received')
                )
              )
            )
        ) h
        WHERE true
        ON CONFLICT DO NOTHING
        RETURNING prompt_uuid
      `.pipe(Effect.orElseSucceed(() => []));
      if (inserted.length === 0) return "untied" as const;
      tied.add(uuid);
      note(uuid);
      return "tied" as const;
    });

    // Sol R2 B2: revalidate a revision follow-up tie atomically on echo so an attempt
    // supersession, withdrawal, drop, or source replacement after tie creation and before echo
    // can never be reported as accepted.
    const receiveFollowUp = Effect.fn("ClaudeSteerObserver.receiveFollowUp")(function* (
      uuid: string,
      offeredTie: Tie,
    ) {
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const [received] = yield* sql<Tie>`
        UPDATE factory_steering_claude_ties SET state = 'received'
        WHERE prompt_uuid = ${uuid} AND state = 'offered'
          AND EXISTS (
            SELECT 1
            FROM factory_steering_revision_followups f
            JOIN factory_steering_commands c ON c.command_id = f.command_id
            JOIN factory_attempts a ON a.attempt_id = f.attempt_id
            JOIN factory_turns t ON t.attempt_id = f.attempt_id AND t.turn_epoch = f.turn_epoch
            WHERE f.command_id = ${offeredTie.command_id}
              AND f.delivery_id = ${offeredTie.delivery_id}
              AND f.state = 'sent'
              AND a.step_id = ${`step:${threadId}`}
              AND a.active = 1
              AND (a.turn_epoch IS NULL OR (a.turn_open = 1 AND a.turn_epoch = f.turn_epoch))
              AND t.native_turn_ref = ${offeredTie.provider_turn_id}
              AND c.target_attempt_id = f.attempt_id
              AND c.delivery_turn_epoch = f.turn_epoch
              AND (f.source_delivery_id IS NULL OR c.delivery_id = f.source_delivery_id)
              AND NOT EXISTS (
                SELECT 1 FROM factory_steering_turn_ends te
                WHERE te.attempt_id = f.attempt_id AND te.turn_epoch = f.turn_epoch
              )
              AND (
                c.delivered_at IS NOT NULL
                OR (
                  c.delivery_state = 'waiting_on_tool'
                  AND c.delivery_id IS NOT NULL
                  AND c.continued_from_epoch IS NULL
                  AND c.withdrawn_at IS NULL
                  AND (c.wait_deadline_ms IS NULL OR c.wait_deadline_ms > ${nowMs})
                  AND c.command_id NOT IN (SELECT command_id FROM factory_steering_stop_in_flight)
                  AND NOT EXISTS (
                    SELECT 1 FROM factory_steering_stop_holds h
                    WHERE h.request_id = c.request_id AND h.step_id = c.step_id
                      AND h.state <> 'released'
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM factory_steering_commands rs WHERE rs.resend_of = c.command_id
                  )
                  AND EXISTS (
                    SELECT 1 FROM factory_steering_claude_ties orig
                    WHERE orig.command_id = c.command_id
                      AND orig.delivery_id = COALESCE(f.source_delivery_id, c.delivery_id)
                      AND orig.provider_turn_id = t.native_turn_ref
                      AND orig.state IN ('offered', 'received')
                  )
                )
              )
          )
        RETURNING prompt_uuid, command_id, delivery_id, provider_turn_id, state
      `;
      return received;
    });

    const offer: ClaudeAdapterSupport.ClaudeAgentSdkQuerySession["offer"] = Effect.fn(
      "ClaudeSteerObserver.offer",
    )(function* (message, onQueued) {
      const steers = textBlocksOf(message).flatMap((block) => {
        const steer = deliveredSteerOf(block);
        return steer === null ? [] : [steer];
      });
      const [steer] = steers;
      const uuid = message.uuid;
      if (steer === undefined) {
        if (uuid !== undefined) yield* lock.withPermits(1)(Effect.sync(() => note(uuid)));
        return yield* session.offer(message, onQueued);
      }
      // Only steering writes the header. A hand-off that does not tie here, fresh and in flight to
      // this thread, never reaches Claude, however often the stock worker retries it (Sol S8). A
      // tie that is not unique marks nothing delivered (Fable, 17:50 UTC). The block must carry the
      // person's words exactly, and one that does not leaves the hand-off as it was (19:32 UTC).
      const handOff =
        steers.length === 1
          ? yield* inFlight(threadId, steer.commandId).pipe(Effect.orElseSucceed(() => null))
          : null;
      if (
        uuid === undefined ||
        handOff === null ||
        handOff.content === null ||
        (handOff.header !== null && steer.header !== handOff.header) ||
        steer.text !== providerSteerText(steer.header, handOff.content) ||
        refused.has(handOff.delivery_id)
      ) {
        return yield* refusedOffer;
      }
      const outcome = yield* lock.withPermits(1)(tie(uuid, handOff));
      if (outcome === "untied") return yield* refusedOffer;
      if (outcome === "closed") {
        refused.add(handOff.delivery_id);
        yield* report(
          { ...handOff, prompt_uuid: uuid, command_id: handOff.commandId, state: "refused" },
          { reason: "adapter_refused" },
        );
        return yield* refusedOffer;
      }
      // A result that lands from here on finds the tie and marks it queued, never received.
      return yield* session.offer(message, onQueued).pipe(
        Effect.tapError(() =>
          observed(
            Effect.gen(function* () {
              waiting.delete(uuid);
              // Never queued, even if a result marked it so meanwhile (Sol S2).
              const dropped = yield* advance(uuid, ["offered", "queued"], "dropped");
              if (dropped !== undefined) yield* report(dropped, { reason: "adapter_refused" });
            }),
          ),
        ),
      );
    });

    const seen = (message: SDKMessage) =>
      observed(
        Effect.gen(function* () {
          for (const uuid of echoesOf(message)) {
            waiting.delete(uuid);
            if (heldFor.delete(uuid)) heldStarted = true;
            if (uuid === turnPrompt) confirmed = true;
            if (tied.has(uuid)) {
              const offeredTie = yield* readOfferedTie(uuid);
              if (offeredTie !== undefined) {
                const received =
                  followUpRevisionOf(offeredTie.command_id, offeredTie.delivery_id) !== null
                    ? yield* receiveFollowUp(uuid, offeredTie)
                    : yield* sql<Tie>`
                    UPDATE factory_steering_claude_ties SET state = 'received'
                    WHERE thread_id = ${threadId} AND prompt_uuid = ${uuid} AND state = 'offered'
                      AND EXISTS (${liveOriginal(offeredTie.command_id, offeredTie.delivery_id, offeredTie.provider_turn_id, "echo")})
                    RETURNING prompt_uuid, command_id, delivery_id, provider_turn_id, state
                  `.pipe(Effect.map(([tie]) => tie));
                if (received !== undefined) {
                  yield* report(received, { kind: "receipt" });
                } else {
                  const stale = yield* advance(uuid, ["offered"], "ran");
                  if (stale !== undefined) yield* report(stale, { reason: "ran_after_turn" });
                }
                continue;
              }
            }
            // Seen running after its turn ended, here or in a later query (condition 1).
            const late = yield* advance(
              uuid,
              tied.has(uuid) ? ["queued", "ended"] : ["offered", "queued", "ended"],
              "ran",
            );
            if (late !== undefined) {
              yield* report(late, { reason: "ran_after_turn" });
            } else if (offered.has(uuid)) {
              // An echo of a prompt it sends anyway qualifies the session (17:48 UTC).
              echoes = true;
              yield* setProof({ owner, proven: true });
            }
          }
          const lifecycle = lifecycleOf(message);
          if (
            lifecycle !== null &&
            ["cancelled", "discarded", "refused"].includes(lifecycle.state)
          ) {
            waiting.delete(lifecycle.uuid);
            heldFor.delete(lifecycle.uuid);
            // Queued after its turn too: Claude has let it go, so the factory may carry it on.
            const dropped = yield* advance(lifecycle.uuid, ["offered", "queued"], "dropped");
            if (dropped !== undefined) yield* report(dropped, { reason: "adapter_refused" });
            // The adapter ends a held turn once the last steer it waits for is dropped, even
            // after a root frame of it was seen (Sol S10).
            if (held && !heldStarted && heldFor.size === 0) {
              held = false;
              turnOpen = false;
              steered = false;
              interrupted = false;
              current = new Set();
              turnPrompt = null;
              confirmed = false;
            }
          }
          if (isRootFrame(message)) turnOpen = true;
          if (endsNoTurn(message)) return;
          // The adapter's rules for a result that ends another turn, before this one's echo.
          const echoed = echoesOf(message);
          const origin = originKindOf(message);
          if (
            turnPrompt !== null &&
            !confirmed &&
            (echoed.length > 0
              ? !echoed.some((uuid) => current.has(uuid))
              : echoes && origin !== undefined && origin !== "human")
          )
            return;
          if (steered && !interrupted && isSteeringAbort(message)) return;
          turnOpen = false;
          // A stopped turn's queued prompts are dropped unread (the adapter's note at
          // finalizeActiveTurn). A successful result that echoes, with a steer still waiting, is
          // held by the adapter for that steer, which runs as a later native turn (Sol S1).
          if (interrupted) waiting.clear();
          const pending = [...current].filter((uuid) => waiting.has(uuid));
          held =
            !interrupted &&
            message.type === "result" &&
            message.subtype === "success" &&
            !message.is_error &&
            echoed.length > 0 &&
            pending.length > 0;
          heldFor.clear();
          heldStarted = false;
          for (const uuid of pending) if (held) heldFor.add(uuid);
          steered = false;
          interrupted = false;
          // A held turn goes on as the same turn; any other ends it.
          if (!held) {
            current = new Set();
            turnPrompt = null;
            confirmed = false;
          }
          const queued = yield* advanceAll(tied, ["offered"], "queued");
          for (const late of queued) yield* report(late, { reason: "queued_after_turn" });
        }),
      );

    const ended = observed(
      Effect.gen(function* () {
        const unrun = yield* advanceAll(tied, ["offered", "queued"], "ended");
        for (const late of unrun) yield* report(late, { reason: "session_ended_unrun" });
        yield* setProof(null);
      }),
    );

    return {
      ...session,
      offer,
      interrupt: Effect.sync(() => {
        interrupted = true;
      }).pipe(Effect.andThen(session.interrupt)),
      messages: session.messages.pipe(Stream.tap(seen), Stream.ensuring(ended)),
    };
  };

  return (stock: ClaudeAdapterSupport.ClaudeAgentSdkQueryRunnerShape) =>
    ClaudeAdapterSupport.ClaudeAgentSdkQueryRunner.of({
      ...stock,
      open: Effect.fn("ClaudeSteerObserver.open")(function* (input) {
        const session = yield* stock.open(input);
        const owner = {};
        yield* Ref.update(sessions.proven, (proven) =>
          new Map(proven).set(input.threadId, { owner, proven: false }),
        );
        return wrap(input.threadId, owner, session);
      }),
    });
});

/**
 * The runner the provider layers use: the stock one, observed when the factory is on. Off, it is
 * the stock runner itself, so stock Claude is unchanged.
 */
export const layerQueryRunner = Layer.effect(
  ClaudeAdapterSupport.ClaudeAgentSdkQueryRunner,
  Effect.gen(function* () {
    const stock = yield* ClaudeAdapterSupport.ClaudeAgentSdkQueryRunner;
    // A malformed switch fails loudly, as it does for the factory's other layers.
    const enabled = yield* Config.Boolean("T3CODE_FACTORY").pipe(
      Config.withDefault(false),
      Effect.orDie,
    );
    if (!enabled) return stock;
    return (yield* makeObserver)(stock);
  }),
).pipe(
  Layer.provide(
    Layer.mergeAll(ClaudeAdapterSupport.layerQueryRunner, layerSessions, layerReceipts),
  ),
);
